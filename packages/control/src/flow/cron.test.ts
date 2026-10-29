import { describe, expect, it } from 'vitest'
import type { FlowTrigger } from '@starhive/contracts'
import {
  MAX_CATCH_UP_OCCURRENCES,
  dueOccurrences,
  matchesCron,
  nextCronOccurrence,
  nextDueAt,
  parseCron,
} from './cron.js'
import { FlowError } from './errors.js'

const T0 = Date.parse('2026-01-01T00:00:00.000Z')

function interval(intervalMs: number): FlowTrigger {
  return { kind: 'interval', intervalMs, catchUp: 'all' }
}

function cron(expression: string): FlowTrigger {
  return { kind: 'cron', cron: expression, catchUp: 'all' }
}

describe('three-field cron parser', () => {
  it('parses wildcards, ranges, steps and lists per field', () => {
    const schedule = parseCron('1-5/2 9,17 */15')
    expect([...schedule.days].sort((a, b) => a - b)).toEqual([1, 3, 5])
    expect([...schedule.hours].sort((a, b) => a - b)).toEqual([9, 17])
    expect([...schedule.minutes].sort((a, b) => a - b)).toEqual([0, 15, 30, 45])
  })

  it('rejects wrong field counts and out-of-range values', () => {
    expect(() => parseCron('* *')).toThrow(FlowError)
    expect(() => parseCron('* * * *')).toThrow(FlowError)
    expect(() => parseCron('32 * *')).toThrow(FlowError)
    expect(() => parseCron('* 24 *')).toThrow(FlowError)
    expect(() => parseCron('* * 60')).toThrow(FlowError)
    expect(() => parseCron('0-1-2 * *')).toThrow(FlowError)
    expect(() => parseCron('* * */0')).toThrow(FlowError)
  })

  it('matches UTC day/hour/minute', () => {
    const schedule = parseCron('15 9 30')
    expect(matchesCron(schedule, new Date('2026-01-15T09:30:00.000Z'))).toBe(true)
    expect(matchesCron(schedule, new Date('2026-01-15T09:31:00.000Z'))).toBe(false)
    expect(matchesCron(schedule, new Date('2026-01-16T09:30:00.000Z'))).toBe(false)
  })

  it('finds the next matching minute strictly after the cursor', () => {
    expect(nextCronOccurrence('1 9 30', T0)).toBe(Date.parse('2026-01-01T09:30:00.000Z'))
    expect(nextCronOccurrence('* * */15', T0)).toBe(Date.parse('2026-01-01T00:15:00.000Z'))
    expect(nextCronOccurrence('* * */15', Date.parse('2026-01-01T00:15:00.000Z'))).toBe(
      Date.parse('2026-01-01T00:30:00.000Z'),
    )
    // Day 31 does not exist in February: March 31 is the next match.
    expect(nextCronOccurrence('31 0 0', T0)).toBe(Date.parse('2026-01-31T00:00:00.000Z'))
    expect(nextCronOccurrence('31 0 0', Date.parse('2026-02-01T00:00:00.000Z'))).toBe(
      Date.parse('2026-03-31T00:00:00.000Z'),
    )
  })
})

describe('due occurrence enumeration', () => {
  it('enumerates every interval tick in (baseline, now]', () => {
    expect(dueOccurrences(interval(60_000), T0, T0 + 5 * 60_000)).toEqual([
      T0 + 60_000,
      T0 + 120_000,
      T0 + 180_000,
      T0 + 240_000,
      T0 + 300_000,
    ])
  })

  it('returns nothing when now is at or before the baseline', () => {
    expect(dueOccurrences(interval(60_000), T0, T0)).toEqual([])
    expect(dueOccurrences(interval(60_000), T0, T0 - 60_000)).toEqual([])
  })

  it('enumerates cron ticks', () => {
    expect(dueOccurrences(cron('* * */15'), T0, T0 + 31 * 60_000)).toEqual([
      T0 + 15 * 60_000,
      T0 + 30 * 60_000,
    ])
  })

  it('never returns occurrences for manual triggers', () => {
    const manual: FlowTrigger = { kind: 'manual', catchUp: 'all' }
    expect(dueOccurrences(manual, T0, T0 + 1_000_000)).toEqual([])
    expect(nextDueAt(manual, T0)).toBeUndefined()
  })

  it('caps enumeration so a bad clock cannot loop forever', () => {
    const due = dueOccurrences(interval(1), 0, MAX_CATCH_UP_OCCURRENCES * 2)
    expect(due).toHaveLength(MAX_CATCH_UP_OCCURRENCES)
  })
})
