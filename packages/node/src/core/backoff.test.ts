import { describe, expect, it } from 'vitest'
import { ReconnectBackoff } from './backoff.js'

describe('ReconnectBackoff', () => {
  it('grows exponentially without jitter and caps at maxDelayMs', () => {
    const backoff = new ReconnectBackoff({
      baseDelayMs: 100,
      maxDelayMs: 700,
      fullJitter: false,
    })
    expect([1, 2, 3, 4, 5].map(() => backoff.nextDelayMs())).toEqual([
      100, 200, 400, 700, 700,
    ])
    expect(backoff.attempt).toBe(5)
  })

  it('never goes below the base or above the cap with full jitter', () => {
    const zero = new ReconnectBackoff({
      baseDelayMs: 1_000,
      maxDelayMs: 30_000,
      random: () => 0,
    })
    expect(zero.nextDelayMs()).toBe(1_000)
    expect(zero.nextDelayMs()).toBe(1_000)

    const almostOne = new ReconnectBackoff({
      baseDelayMs: 1_000,
      maxDelayMs: 30_000,
      random: () => 0.999_999,
    })
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const delay = almostOne.nextDelayMs()
      expect(delay).toBeGreaterThanOrEqual(1_000)
      expect(delay).toBeLessThanOrEqual(30_000)
    }
    expect(almostOne.nextDelayMs()).toBeGreaterThan(29_000)
    expect(almostOne.nextDelayMs()).toBeLessThanOrEqual(30_000)
  })

  it('resets to the first-attempt floor after a stable connection', () => {
    const backoff = new ReconnectBackoff({
      baseDelayMs: 500,
      maxDelayMs: 8_000,
      fullJitter: false,
    })
    expect(backoff.nextDelayMs()).toBe(500)
    expect(backoff.nextDelayMs()).toBe(1_000)
    expect(backoff.nextDelayMs()).toBe(2_000)
    backoff.reset()
    expect(backoff.nextDelayMs()).toBe(500)
  })

  it('rejects invalid pacing values', () => {
    expect(() => new ReconnectBackoff({ baseDelayMs: -1 })).toThrow(RangeError)
    expect(() => new ReconnectBackoff({ maxDelayMs: Number.NaN })).toThrow(RangeError)
  })
})
