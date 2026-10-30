import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { formatLocalDate, formatLocalTime } from './session-time'

// Fixed instant: 2026-10-30 17:05 UTC (a date boundary in UTC+8).
const INSTANT = Date.UTC(2026, 9, 30, 17, 5)

describe('session-time local formatting', () => {
  const originalTz = process.env.TZ

  beforeEach(() => {
    process.env.TZ = 'Asia/Shanghai'
  })

  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ
    else process.env.TZ = originalTz
  })

  it('renders a known UTC instant in the local timezone', () => {
    expect(formatLocalTime(INSTANT)).toBe('10-31 01:05')
    expect(formatLocalDate(INSTANT)).toBe('2026-10-31')
  })

  it('never falls back to the UTC ISO slice', () => {
    expect(formatLocalTime(INSTANT)).not.toBe('10-30 17:05')
    expect(formatLocalDate(INSTANT)).not.toBe('2026-10-30')
  })

  it('returns an empty string for non-finite input', () => {
    expect(formatLocalTime(Number.NaN)).toBe('')
    expect(formatLocalDate(Number.POSITIVE_INFINITY)).toBe('')
  })
})
