import { describe, expect, it } from 'vitest'
import { newAttemptId, newGrantId, type Principal } from '@starhive/contracts'
import { rawRows, useTempStores } from '../store/test-helpers.js'
import { POLICY_REPOSITORY, PolicyError, PolicyService } from './index.js'

const { tempHome, openStore } = useTempStores()

const principal: Principal = { kind: 'web_user', userId: 'user-1' }

function fixedClock(start = '2026-01-01T00:00:00.000Z') {
  let current = Date.parse(start)
  return {
    now: () => current,
    advance(ms: number): void {
      current += ms
    },
    at: () => new Date(current).toISOString(),
  }
}

function makeService(now: () => number = Date.now) {
  const store = openStore({ home: tempHome() })
  const service = new PolicyService({ store, now })
  return { store, service }
}

function auditActions(dbPath: string): string[] {
  return rawRows(dbPath, 'SELECT action FROM audit_log ORDER BY id').map((row) =>
    String(row.action),
  )
}

function expectPolicyError(fn: () => unknown, code: PolicyError['code']): void {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(PolicyError)
    expect((error as PolicyError).code).toBe(code)
    return
  }
  throw new Error(`expected PolicyError ${code}`)
}

describe('Grant lifecycle', () => {
  it('issues a Grant bound to an attempt and consumes uses atomically', () => {
    const clock = fixedClock()
    const { store, service } = makeService(clock.now)
    const attemptId = newAttemptId()

    const grant = service.issue({
      principal,
      action: 'vault.use',
      scope: { credential: 'cred-1' },
      attemptId,
      maxUses: 2,
      ttlMs: 60_000,
    })

    expect(grant.status).toBe('active')
    expect(grant.usesRemaining).toBe(2)
    expect(grant.subject).toBe('web_user:user-1')
    expect(grant.attemptId).toBe(attemptId)

    const first = service.consume(grant.grantId, attemptId)
    expect(first.usesRemaining).toBe(1)
    expect(first.status).toBe('active')

    const second = service.consume(grant.grantId, attemptId)
    expect(second.usesRemaining).toBe(0)
    expect(second.status).toBe('exhausted')

    expect(
      rawRows(
        store.dbPath,
        'SELECT status, uses_remaining FROM policy_grants WHERE grant_id = ?',
        grant.grantId,
      ),
    ).toEqual([{ status: 'exhausted', uses_remaining: 0 }])
    expect(auditActions(store.dbPath)).toEqual([
      'policy.grant.issue',
      'policy.grant.consume',
      'policy.grant.consume',
    ])
  })

  it('uses the conditional UPDATE changes count as the consumption authority', () => {
    const clock = fixedClock()
    const { store, service } = makeService(clock.now)
    const attemptId = newAttemptId()
    const grant = service.issue({
      principal,
      action: 'vault.use',
      attemptId,
      maxUses: 1,
      ttlMs: 60_000,
    })

    // Two serial consume attempts model the race: only one conditional UPDATE
    // may report changes = 1, the other must report 0.
    const repo = store.repo(POLICY_REPOSITORY)
    const first = repo.run('consume_grant', grant.grantId, attemptId, clock.at())
    const second = repo.run('consume_grant', grant.grantId, attemptId, clock.at())

    expect(Number(first.changes)).toBe(1)
    expect(Number(second.changes)).toBe(0)
  })

  it('rejects consumption after expiry and audits the denial', () => {
    const clock = fixedClock()
    const { store, service } = makeService(clock.now)
    const attemptId = newAttemptId()
    const grant = service.issue({
      principal,
      action: 'vault.use',
      attemptId,
      maxUses: 1,
      ttlMs: 1_000,
    })

    clock.advance(1_001)
    expectPolicyError(
      () => service.consume(grant.grantId, attemptId),
      'POLICY_GRANT_EXPIRED',
    )
    expect(auditActions(store.dbPath)).toContain('policy.grant.consume.deny')
    expect(
      rawRows(
        store.dbPath,
        'SELECT uses_remaining FROM policy_grants WHERE grant_id = ?',
        grant.grantId,
      )[0]?.uses_remaining,
    ).toBe(1)
  })

  it('rejects a mismatched attempt without decrementing uses', () => {
    const clock = fixedClock()
    const { store, service } = makeService(clock.now)
    const attemptId = newAttemptId()
    const grant = service.issue({
      principal,
      action: 'vault.use',
      attemptId,
      maxUses: 1,
      ttlMs: 60_000,
    })

    expectPolicyError(
      () => service.consume(grant.grantId, newAttemptId()),
      'POLICY_GRANT_ATTEMPT_MISMATCH',
    )
    expect(
      rawRows(
        store.dbPath,
        'SELECT uses_remaining FROM policy_grants WHERE grant_id = ?',
        grant.grantId,
      )[0]?.uses_remaining,
    ).toBe(1)
    expect(auditActions(store.dbPath)).toContain('policy.grant.consume.deny')
  })

  it('rejects consumption once uses are exhausted', () => {
    const clock = fixedClock()
    const { store, service } = makeService(clock.now)
    const attemptId = newAttemptId()
    const grant = service.issue({
      principal,
      action: 'vault.use',
      attemptId,
      maxUses: 1,
      ttlMs: 60_000,
    })

    service.consume(grant.grantId, attemptId)
    expectPolicyError(
      () => service.consume(grant.grantId, attemptId),
      'POLICY_GRANT_EXHAUSTED',
    )
    expect(auditActions(store.dbPath)).toContain('policy.grant.consume.deny')
  })

  it('revokes an active Grant and rejects later consumption', () => {
    const clock = fixedClock()
    const { store, service } = makeService(clock.now)
    const attemptId = newAttemptId()
    const grant = service.issue({
      principal,
      action: 'vault.use',
      attemptId,
      maxUses: 1,
      ttlMs: 60_000,
    })

    const revoked = service.revoke(grant.grantId, 'operator request')
    expect(revoked.status).toBe('revoked')
    expect(revoked.revokedAt).toBeDefined()
    expect(revoked.revokeReason).toBe('operator request')

    expectPolicyError(
      () => service.consume(grant.grantId, attemptId),
      'POLICY_GRANT_REVOKED',
    )
    expect(auditActions(store.dbPath)).toEqual([
      'policy.grant.issue',
      'policy.grant.revoke',
      'policy.grant.consume.deny',
    ])
  })

  it('reports missing Grants with structured errors', () => {
    const { store, service } = makeService()
    const unknownGrantId = newGrantId()

    expectPolicyError(
      () => service.consume(unknownGrantId, newAttemptId()),
      'POLICY_GRANT_NOT_FOUND',
    )
    expectPolicyError(
      () => service.revoke(unknownGrantId),
      'POLICY_GRANT_NOT_FOUND',
    )
    expect(auditActions(store.dbPath)).toEqual([
      'policy.grant.consume.deny',
      'policy.grant.revoke.deny',
    ])
  })

  it('validates issue requests before touching the store', () => {
    const clock = fixedClock()
    const { store, service } = makeService(clock.now)

    expectPolicyError(
      () =>
        service.issue({
          principal,
          action: 'vault.use',
          attemptId: newAttemptId(),
          maxUses: 0,
          ttlMs: 1_000,
        }),
      'POLICY_INVALID_REQUEST',
    )
    expectPolicyError(
      () =>
        service.issue({
          principal,
          action: 'vault.use',
          attemptId: newAttemptId(),
          maxUses: 1,
        }),
      'POLICY_INVALID_REQUEST',
    )
    expectPolicyError(
      () =>
        service.issue({
          principal,
          action: 'vault.use',
          attemptId: 'not-an-attempt',
          maxUses: 1,
          ttlMs: 1_000,
        }),
      'POLICY_INVALID_REQUEST',
    )
    expect(auditActions(store.dbPath)).toEqual([])
  })
})
