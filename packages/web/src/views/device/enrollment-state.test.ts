import { describe, expect, it } from 'vitest'
import {
  copyCommandText,
  enrollmentErrorCopy,
  enrollmentReducer,
  enrollmentReleaseTarget,
  formatCountdown,
  initialEnrollmentState,
  isTrustedManagementOrigin,
  joinBlocker,
  ticketListLabel,
  ticketTerminalCopy,
  type EnrollmentFlowState,
} from './enrollment-state'

const NOW = Date.parse('2026-10-31T00:00:00.000Z')
const EXPIRES = new Date(NOW + 15 * 60_000).toISOString()

const ticket = {
  ticketId: 'tkt_1',
  expiresAt: EXPIRES,
  state: 'issued' as const,
  purpose: 'join',
}

function revealed(): EnrollmentFlowState {
  return enrollmentReducer(
    enrollmentReducer(initialEnrollmentState(NOW), { type: 'issue-start', now: NOW }),
    { type: 'issue-ok', ticket, now: NOW },
  )
}

describe('enrollment command flow', () => {
  it('issues, reveals and counts down 15:00', () => {
    let state = enrollmentReducer(
      enrollmentReducer(initialEnrollmentState(NOW), { type: 'issue-start', now: NOW }),
      { type: 'issue-ok', ticket, now: NOW },
    )
    expect(state.stage).toBe('issued')
    state = enrollmentReducer(state, { type: 'reveal-start', now: NOW })
    state = enrollmentReducer(state, { type: 'reveal-ok', command: 'bash ...', now: NOW })
    expect(state.stage).toBe('revealed')
    expect(state.command).toBe('bash ...')
    expect(formatCountdown(state.ticket?.expiresAt, NOW)).toBe('15:00')
  })

  it('clears the command on close and keeps only ticket metadata', () => {
    let state = revealed()
    state = enrollmentReducer(state, { type: 'reveal-ok', command: 'secret', now: NOW })
    state = enrollmentReducer(state, { type: 'close', now: NOW })
    expect(state.stage).toBe('lost')
    expect(state.command).toBeUndefined()
    expect(state.ticket?.ticketId).toBe('tkt_1')
  })

  it('expires exactly at expiresAt and clears the command', () => {
    let state = revealed()
    state = enrollmentReducer(state, { type: 'reveal-ok', command: 'secret', now: NOW })
    state = enrollmentReducer(state, { type: 'tick', now: NOW + 14 * 60_000 })
    expect(state.stage).toBe('revealed')
    state = enrollmentReducer(state, { type: 'tick', now: NOW + 15 * 60_000 })
    expect(state.stage).toBe('expired')
    expect(state.command).toBeUndefined()
    expect(formatCountdown(state.ticket?.expiresAt, NOW + 15 * 60_000)).toBe('00:00')
  })

  it('handles already-revealed and invalid tickets explicitly', () => {
    const lost = enrollmentReducer(revealed(), {
      type: 'reveal-error',
      code: 'TICKET_ALREADY_REVEALED',
      now: NOW,
    })
    expect(lost.stage).toBe('lost')
    expect(enrollmentErrorCopy('TICKET_ALREADY_REVEALED').copy).toContain('先撤销旧令牌')

    const expired = enrollmentReducer(revealed(), {
      type: 'reveal-error',
      code: 'TICKET_INVALID',
      now: NOW,
    })
    expect(expired.stage).toBe('expired')
  })

  it('surfaces rate limiting and preflight reasons', () => {
    const limited = enrollmentReducer(revealed(), {
      type: 'reveal-error',
      code: 'RATE_LIMITED',
      now: NOW,
    })
    expect(limited.stage).toBe('error')
    expect(enrollmentErrorCopy('RATE_LIMITED').title).toContain('频繁')

    const blocked = enrollmentReducer(initialEnrollmentState(NOW), {
      type: 'issue-error',
      code: 'ENROLLMENT_UNAVAILABLE',
      reason: 'release',
      now: NOW,
    })
    expect(blocked.stage).toBe('preflight-blocked')
    expect(enrollmentErrorCopy('ENROLLMENT_UNAVAILABLE', 'release').title).toContain('初始 release')

    const noRoute = enrollmentReducer(initialEnrollmentState(NOW), {
      type: 'issue-error',
      code: 'ENROLLMENT_UNAVAILABLE',
      reason: 'route',
      now: NOW,
    })
    expect(noRoute.errorReason).toBe('route')
  })

  it('treats a replayed non-issued ticket as terminal', () => {
    const state = enrollmentReducer(initialEnrollmentState(NOW), {
      type: 'issue-ok',
      ticket: { ...ticket, state: 'consumed' },
      now: NOW,
    })
    expect(state.stage).toBe('consumed')
    expect(ticketTerminalCopy('consumed')?.copy).toContain('不表示安装完成')
  })
})

describe('enrollment preflight and helpers', () => {
  it('orders blockers: route, release, trusted origin, gateway health', () => {
    const base = {
      trusted: true,
      routeReady: true,
      releaseReady: true,
      gatewayHealth: 'healthy' as const,
    }
    expect(joinBlocker({ ...base, routeReady: false })).toContain('route')
    expect(joinBlocker({ ...base, releaseReady: false })).toContain('初始 release')
    expect(joinBlocker({ ...base, trusted: false })).toContain('受信来源')
    expect(joinBlocker({ ...base, gatewayHealth: 'route-down' })).toContain('Gateway')
    expect(joinBlocker(base)).toBeUndefined()
  })

  it('accepts the server trusted marker in addition to the local fast path', () => {
    const insecure = { isSecureContext: false, protocol: 'http:', hostname: '10.156.217.13' }
    expect(isTrustedManagementOrigin(insecure)).toBe(false)
    expect(isTrustedManagementOrigin(insecure, true)).toBe(true)
    expect(isTrustedManagementOrigin(insecure, false)).toBe(false)
    expect(isTrustedManagementOrigin({ ...insecure, hostname: 'localhost' })).toBe(true)
    expect(isTrustedManagementOrigin({ ...insecure, protocol: 'https:' })).toBe(true)
    // Unknown marker keeps the conservative local decision.
    expect(isTrustedManagementOrigin(insecure, undefined)).toBe(false)
  })

  it('prefers the configured initial release and labels the published fallback', () => {
    const initial = 'a'.repeat(64)
    expect(
      enrollmentReleaseTarget({
        manifests: [{ id: 'b'.repeat(64), releaseDigest: 'b'.repeat(64) }],
        defaultId: 'b'.repeat(64),
        initialReleaseDigest: initial,
      }),
    ).toEqual({ digest: initial, source: 'initial', ready: true })

    expect(
      enrollmentReleaseTarget({
        manifests: [
          { id: 'b'.repeat(64), releaseDigest: 'b'.repeat(64) },
          { id: 'a'.repeat(64), releaseDigest: 'a'.repeat(64) },
        ],
        defaultId: 'a'.repeat(64),
      }),
    ).toEqual({ digest: 'a'.repeat(64), source: 'fallback', ready: true })

    expect(enrollmentReleaseTarget({ manifests: [], defaultId: '' })).toEqual({ ready: false })
  })

  it('labels ticket list states without exposing a secret', () => {
    expect(
      ticketListLabel({ ticketId: 't1', purpose: 'join', state: 'issued', expiresAt: EXPIRES }, NOW),
    ).toBe('未使用 · 剩余 15:00')
    expect(
      ticketListLabel({ ticketId: 't1', purpose: 'join', state: 'revoked', expiresAt: EXPIRES }, NOW),
    ).toContain('已撤销')
  })

  it('copy degrades to manual and never claims success', async () => {
    expect(
      await copyCommandText('cmd', {
        writeText: async () => undefined,
      }),
    ).toBe('copied')
    expect(
      await copyCommandText('cmd', {
        writeText: async () => {
          throw new Error('denied')
        },
      }),
    ).toBe('manual')
    expect(await copyCommandText('cmd')).toBe('manual')
  })
})
