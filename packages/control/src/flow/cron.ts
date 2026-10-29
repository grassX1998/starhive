/**
 * M3 schedule arithmetic for Flow triggers (docs/21 §3.11).
 *
 * Two schedule kinds are supported:
 *   - `interval`: fixed milliseconds;
 *   - `cron`: a deliberately small three-field form
 *     `day-of-month hour minute` (M3; the full five/six-field cron is P1 —
 *     docs/21 §3.11 note "M3 用 interval + 简化 cron").
 *
 * Field syntax per field: `*`, `a`, `a-b`, `a-b/step`, `*\/step` and comma
 * lists of those. Matching uses UTC so restart/catch-up arithmetic does not
 * depend on the host timezone.
 *
 * `dueOccurrences()` enumerates every occurrence in `(baseline, now]`, which is
 * what lets the scheduler implement `skip` / `once` / `all` catch-up with one
 * shared primitive.
 *
 * @module @starhive/control/flow/cron
 */
import type { FlowTrigger } from '@starhive/contracts'
import { FlowError } from './errors.js'

const MINUTE_MS = 60_000
/** Upper bound on a single next-occurrence search (366 days). */
const MAX_SEARCH_MINUTES = 366 * 24 * 60
/** Safety cap on catch-up enumeration so a bad clock cannot loop forever. */
export const MAX_CATCH_UP_OCCURRENCES = 1_000

export interface CronSchedule {
  readonly days: ReadonlySet<number>
  readonly hours: ReadonlySet<number>
  readonly minutes: ReadonlySet<number>
}

function parseField(raw: string, min: number, max: number, label: string): Set<number> {
  const values = new Set<number>()
  for (const part of raw.split(',')) {
    const token = part.trim()
    if (token.length === 0) {
      throw new FlowError('invalid_trigger', `cron ${label} field has an empty entry`)
    }
    const [rangePart, stepPart, ...rest] = token.split('/')
    if (rest.length > 0 || rangePart === undefined) {
      throw new FlowError('invalid_trigger', `cron ${label} field is malformed: ${token}`)
    }
    let step = 1
    if (stepPart !== undefined) {
      step = Number(stepPart)
      if (!Number.isInteger(step) || step <= 0) {
        throw new FlowError('invalid_trigger', `cron ${label} step must be a positive integer`)
      }
    }

    let start: number
    let end: number
    if (rangePart === '*') {
      start = min
      end = max
    } else if (rangePart.includes('-')) {
      const [rawStart, rawEnd, ...extra] = rangePart.split('-')
      if (extra.length > 0 || rawStart === undefined || rawEnd === undefined) {
        throw new FlowError('invalid_trigger', `cron ${label} range is malformed: ${token}`)
      }
      start = parseNumber(rawStart, min, max, label)
      end = parseNumber(rawEnd, min, max, label)
      if (start > end) {
        throw new FlowError('invalid_trigger', `cron ${label} range is reversed: ${token}`)
      }
    } else {
      start = parseNumber(rangePart, min, max, label)
      // `a/step` is not standard; require an explicit `a-b/step` form.
      end = stepPart === undefined ? start : max
    }

    for (let value = start; value <= end; value += step) values.add(value)
  }
  if (values.size === 0) {
    throw new FlowError('invalid_trigger', `cron ${label} field selects no values`)
  }
  return values
}

function parseNumber(raw: string, min: number, max: number, label: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new FlowError('invalid_trigger', `cron ${label} field must be numeric: ${raw}`)
  }
  const value = Number(raw)
  if (value < min || value > max) {
    throw new FlowError(
      'invalid_trigger',
      `cron ${label} value ${value} is outside ${min}..${max}`,
    )
  }
  return value
}

/**
 * Parse and validate one three-field cron expression.
 *
 * @throws FlowError `invalid_trigger` for any malformed field.
 */
export function parseCron(expression: string): CronSchedule {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 3) {
    throw new FlowError(
      'invalid_trigger',
      'M3 cron expressions have exactly three fields: day-of-month hour minute',
      { expression },
    )
  }
  const [dayField, hourField, minuteField] = fields
  if (dayField === undefined || hourField === undefined || minuteField === undefined) {
    throw new FlowError('invalid_trigger', 'cron expression is incomplete', { expression })
  }
  return {
    days: parseField(dayField, 1, 31, 'day-of-month'),
    hours: parseField(hourField, 0, 23, 'hour'),
    minutes: parseField(minuteField, 0, 59, 'minute'),
  }
}

/** True when `at` (a UTC instant) satisfies the parsed schedule. */
export function matchesCron(schedule: CronSchedule, at: Date): boolean {
  return (
    schedule.days.has(at.getUTCDate()) &&
    schedule.hours.has(at.getUTCHours()) &&
    schedule.minutes.has(at.getUTCMinutes())
  )
}

/**
 * Next UTC minute strictly after `afterMs` that matches `expression`.
 *
 * @returns epoch milliseconds, or `undefined` when no match exists within a
 *   year (e.g. day-of-month 31 in a 28-day month run).
 */
export function nextCronOccurrence(expression: string, afterMs: number): number | undefined {
  const schedule = parseCron(expression)
  const start = Math.floor(afterMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS
  for (let index = 0; index < MAX_SEARCH_MINUTES; index += 1) {
    const candidate = start + index * MINUTE_MS
    if (matchesCron(schedule, new Date(candidate))) return candidate
  }
  return undefined
}

/** Next occurrence strictly after `fromMs` for any non-manual trigger. */
export function nextDueAt(trigger: FlowTrigger, fromMs: number): number | undefined {
  switch (trigger.kind) {
    case 'manual':
      return undefined
    case 'interval':
      return trigger.intervalMs === undefined ? undefined : fromMs + trigger.intervalMs
    case 'cron':
      return trigger.cron === undefined ? undefined : nextCronOccurrence(trigger.cron, fromMs)
  }
}

/**
 * Every occurrence in `(baselineMs, nowMs]`, oldest first, capped at
 * {@link MAX_CATCH_UP_OCCURRENCES}. `baselineMs` is the last fired time (or the
 * trigger's creation time when it has never fired).
 */
export function dueOccurrences(
  trigger: FlowTrigger,
  baselineMs: number,
  nowMs: number,
): number[] {
  if (!Number.isFinite(baselineMs) || !Number.isFinite(nowMs)) {
    throw new FlowError('invalid_trigger', 'schedule baseline/now must be finite timestamps')
  }
  if (nowMs <= baselineMs) return []

  const due: number[] = []
  let cursor = baselineMs
  while (due.length < MAX_CATCH_UP_OCCURRENCES) {
    const next = nextDueAt(trigger, cursor)
    if (next === undefined || next > nowMs) break
    due.push(next)
    cursor = next
  }
  return due
}
