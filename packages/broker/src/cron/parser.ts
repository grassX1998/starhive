/**
 * 零外部依赖的标准 5 段 Cron 表达式解析器（分 时 日 月 周）。
 * - 严格 /^\d+$/ 数值校验，拒绝空串/科学计数法/非法语法；
 * - 按月/日/时跳跃推进，毫秒级计算下一次触发（不阻塞事件循环，覆盖 8 年含闰年）。
 */

export interface ParsedCronExpression {
  expr: string
  minutes: ReadonlySet<number>
  hours: ReadonlySet<number>
  daysOfMonth: ReadonlySet<number>
  months: ReadonlySet<number>
  daysOfWeek: ReadonlySet<number>
  domWildcard: boolean
  dowWildcard: boolean
}

const STRICT_INT_RE = /^\d+$/

function parseStrictInt(raw: string, label: string): number {
  const trimmed = raw.trim()
  if (!STRICT_INT_RE.test(trimmed)) {
    throw new Error(`cron ${label} 包含非法整数: "${raw}"`)
  }
  return Number.parseInt(trimmed, 10)
}

function parseField(
  raw: string,
  min: number,
  max: number,
  label: string,
  normalizeValue?: (n: number) => number,
): { values: Set<number>; wildcard: boolean } {
  const trimmed = raw.trim()
  if (trimmed.length === 0) throw new Error(`cron ${label} 字段不能为空`)
  const values = new Set<number>()
  const wildcard = trimmed === '*'

  for (const segment of trimmed.split(',')) {
    const part = segment.trim()
    if (part.length === 0) throw new Error(`cron ${label} 字段包含空项: "${raw}"`)
    const slashParts = part.split('/')
    if (slashParts.length > 2) throw new Error(`cron ${label} 步长语法非法: "${part}"`)
    const rangePart = slashParts[0]!.trim()
    if (rangePart.length === 0) throw new Error(`cron ${label} 区间不能为空: "${part}"`)
    const step = slashParts.length === 2 ? parseStrictInt(slashParts[1]!, label) : 1
    if (step <= 0) throw new Error(`cron ${label} 步长必须为正整数: "${part}"`)

    let start: number
    let end: number
    if (rangePart === '*') {
      start = min
      end = max
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-')
      if (bounds.length !== 2) throw new Error(`cron ${label} 区间语法非法: "${part}"`)
      start = parseStrictInt(bounds[0]!, label)
      end = parseStrictInt(bounds[1]!, label)
    } else {
      start = parseStrictInt(rangePart, label)
      end = slashParts.length === 2 ? max : start
    }

    if (start < min || end > max || start > end) {
      throw new Error(`cron ${label} 数值超出范围 [${min}-${max}]: "${part}"`)
    }
    for (let v = start; v <= end; v += step) {
      values.add(normalizeValue !== undefined ? normalizeValue(v) : v)
    }
  }

  if (values.size === 0) throw new Error(`cron ${label} 无有效匹配值: "${raw}"`)
  return { values, wildcard }
}

export function parseCronExpression(expr: string): ParsedCronExpression {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) {
    throw new Error(`Cron 表达式必须为标准 5 段（分 时 日 月 周），收到：${expr}`)
  }
  const minute = parseField(parts[0]!, 0, 59, 'minute')
  const hour = parseField(parts[1]!, 0, 23, 'hour')
  const dom = parseField(parts[2]!, 1, 31, 'day-of-month')
  const month = parseField(parts[3]!, 1, 12, 'month')
  const dow = parseField(parts[4]!, 0, 7, 'day-of-week', n => (n === 7 ? 0 : n))

  return {
    expr: expr.trim(),
    minutes: minute.values,
    hours: hour.values,
    daysOfMonth: dom.values,
    months: month.values,
    daysOfWeek: dow.values,
    domWildcard: dom.wildcard,
    dowWildcard: dow.wildcard,
  }
}

interface ZonedParts {
  year: number
  month: number
  day: number
  dayOfWeek: number
  hour: number
  minute: number
}

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

const formatterCache = new Map<string, Intl.DateTimeFormat>()

function getFormatter(timezone?: string): Intl.DateTimeFormat {
  const key = timezone ?? '__local__'
  const cached = formatterCache.get(key)
  if (cached !== undefined) return cached
  const fmt = new Intl.DateTimeFormat('en-US', {
    ...(timezone !== undefined ? { timeZone: timezone } : {}),
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  })
  formatterCache.set(key, fmt)
  return fmt
}

export function validateTimezone(timezone?: string): void {
  if (timezone === undefined) return
  getFormatter(timezone)
}

function zonedPartsOf(date: Date, timezone?: string): ZonedParts {
  const parts = getFormatter(timezone).formatToParts(date)
  let year = 1970
  let minute = 0
  let hour = 0
  let day = 1
  let month = 1
  let dayOfWeek = 0
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value)
    else if (p.type === 'minute') minute = Number(p.value)
    else if (p.type === 'hour') hour = Number(p.value) % 24
    else if (p.type === 'day') day = Number(p.value)
    else if (p.type === 'month') month = Number(p.value)
    else if (p.type === 'weekday') dayOfWeek = WEEKDAY_MAP[p.value] ?? 0
  }
  return { year, minute, hour, day, month, dayOfWeek }
}

function matchesDay(parsed: ParsedCronExpression, p: ZonedParts): boolean {
  const domMatch = parsed.daysOfMonth.has(p.day)
  const dowMatch = parsed.daysOfWeek.has(p.dayOfWeek)
  if (parsed.domWildcard && parsed.dowWildcard) return true
  if (parsed.domWildcard) return dowMatch
  if (parsed.dowWildcard) return domMatch
  return domMatch || dowMatch
}

export function matchesCronAt(
  parsed: ParsedCronExpression,
  date: Date,
  timezone?: string,
): boolean {
  const p = zonedPartsOf(date, timezone)
  if (!parsed.months.has(p.month)) return false
  if (!matchesDay(parsed, p)) return false
  if (!parsed.hours.has(p.hour)) return false
  return parsed.minutes.has(p.minute)
}

function localStampKey(p: ZonedParts): string {
  return `${p.year}-${p.month}-${p.day}-${p.hour}-${p.minute}`
}

/**
 * 跳跃推进计算严格晚于 `after` 的下一次 Cron 触发时间（支持最多 8 年覆盖闰年，毫秒级完成）。
 * 同时过滤 DST 秋季回拨产生的同本地墙钟重复触发。
 */
export function computeNextRunAt(
  expr: string,
  after: Date,
  timezone?: string,
): string | null {
  const parsed = parseCronExpression(expr)
  validateTimezone(timezone)

  const afterKey = localStampKey(zonedPartsOf(after, timezone))
  let cursorMs = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000
  const maxMs = cursorMs + 8 * 366 * 24 * 60 * 60_000
  let iterations = 0
  const maxIterations = 20_000

  while (cursorMs <= maxMs && iterations < maxIterations) {
    iterations += 1
    const p = zonedPartsOf(new Date(cursorMs), timezone)

    if (!parsed.months.has(p.month)) {
      // 先扣除当日已过时分，再跳到下月 1 日 00:00 附近（预留 2 小时 DST 缓冲，单次至少 +1 分钟）
      const daysInMonth = new Date(Date.UTC(p.year, p.month, 0)).getUTCDate()
      const daysLeft = daysInMonth - p.day + 1
      const elapsedMin = p.hour * 60 + p.minute
      const stepMin = daysLeft * 1440 - elapsedMin - 120
      cursorMs += (stepMin >= 1 ? stepMin : Math.max(1, 60 - p.minute)) * 60_000
      continue
    }

    if (!matchesDay(parsed, p)) {
      // 扣除当前时分并预留 2 小时 DST 缓冲，防止 23 小时春季切变日跳过次日 00:00~00:59
      const elapsedMin = p.hour * 60 + p.minute
      const stepMin = 24 * 60 - elapsedMin - 120
      cursorMs += (stepMin >= 1 ? stepMin : Math.max(1, 60 - p.minute)) * 60_000
      continue
    }

    if (!parsed.hours.has(p.hour)) {
      const stepMin = Math.max(1, 60 - p.minute)
      cursorMs += stepMin * 60_000
      continue
    }

    if (!parsed.minutes.has(p.minute)) {
      cursorMs += 60_000
      continue
    }

    // DST 秋季回拨保护：若本地墙钟与 after 完全一致，再向前推进 1 分钟
    if (localStampKey(p) === afterKey) {
      cursorMs += 60_000
      continue
    }

    return new Date(cursorMs).toISOString()
  }
  return null
}
