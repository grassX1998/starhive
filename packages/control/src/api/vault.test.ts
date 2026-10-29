/**
 * Vault API adapter tests: wire validation and principal forwarding only; the
 * domain behavior is covered by `vaultsvc/service.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Principal } from '@starhive/contracts'
import { createStarhiveApiHandler, type StarhiveApiDeps } from './handlers.js'

const PRINCIPAL: Principal = { kind: 'web_user', userId: 'web' }

function vaultHandler(vault: Record<string, unknown>) {
  const deps = { vault } as unknown as StarhiveApiDeps
  return createStarhiveApiHandler(deps, { principal: PRINCIPAL })
}

describe('vault API endpoints', () => {
  it('unlocks and reports the resume counters', async () => {
    const unlock = vi.fn(() => ({ resumed: 1, failed: 0, remaining: 0, stalled: 2 }))
    const result = await vaultHandler({ unlock })(
      'vault/unlock',
      { passphrase: 'pw' },
      new AbortController().signal,
      {},
    )
    expect(result).toEqual({
      ok: true,
      value: { unlocked: true, resumed: 1, failed: 0, remaining: 0, stalled: 2 },
    })
    expect(unlock).toHaveBeenCalledWith('pw')
  })

  it('forwards put/list/issue/revoke/proxy with the web principal', async () => {
    const credential = { credId: 'cred_x', label: 'x', kind: 'high' }
    const gift = { grantId: 'gnt_x' }
    const put = vi.fn(() => credential)
    const list = vi.fn(() => [credential])
    const issue = vi.fn(() => ({ status: 'issued', grant: gift }))
    const revoke = vi.fn(() => gift)
    const useProxy = vi.fn(async () => ({ ok: true, uncertainSideEffect: false }))
    const handler = vaultHandler({ put, list, issue, revoke, useProxy })
    const signal = new AbortController().signal

    expect(
      await handler('vault/put', { label: 'x', secret: 's', kind: 'high' }, signal, {}),
    ).toEqual({ ok: true, value: credential })
    expect(put).toHaveBeenCalledWith(PRINCIPAL, { label: 'x', secret: 's', kind: 'high' })

    expect(await handler('vault/list', {}, signal, {})).toEqual({
      ok: true,
      value: { credentials: [credential] },
    })
    expect(list).toHaveBeenCalledWith(PRINCIPAL)

    const attemptId = 'att_1'
    const issuePayload = {
      credId: 'cred_x',
      uses: 1,
      expiresAt: '2026-05-01T00:01:00.000Z',
      attemptId,
    }
    expect(await handler('vault/issue', issuePayload, signal, {})).toEqual({
      ok: true,
      value: { status: 'issued', grant: gift },
    })
    expect(issue).toHaveBeenCalledWith(PRINCIPAL, issuePayload)

    expect(
      await handler('vault/revoke', { grantId: 'gnt_x', reason: 'done' }, signal, {}),
    ).toEqual({ ok: true, value: gift })
    expect(revoke).toHaveBeenCalledWith(PRINCIPAL, 'gnt_x', 'done')

    const proxyPayload = {
      credId: 'cred_x',
      grantId: 'gnt_x',
      attemptId,
      operation: 'fill',
    }
    expect(await handler('vault/proxy', proxyPayload, signal, {})).toEqual({
      ok: true,
      value: { ok: true, uncertainSideEffect: false },
    })
    expect(useProxy).toHaveBeenCalledWith(PRINCIPAL, proxyPayload)
  })

  it('rejects malformed wire payloads before calling the domain', async () => {
    const put = vi.fn()
    const handler = vaultHandler({ put })
    const result = await handler(
      'vault/put',
      { label: 'x', secret: '', kind: 'high' },
      new AbortController().signal,
      {},
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('invalid_request')
    expect(put).not.toHaveBeenCalled()
  })
})
