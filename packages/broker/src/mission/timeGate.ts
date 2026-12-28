import type { MissionStage, MissionStageInput, MissionTimeGate, MissionTimeGateWindow } from '@starhive/protocol'

const MINUTE_MS = 60_000
const STEP_MINUTES = 15
const MAX_SEARCH_DAYS = 8
const INPLACE_BACKOFF_MIN_MS = 30_000
const INPLACE_BACKOFF_MAX_MS = 300_000

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

interface ZonedTimeParts {
  weekday: number
  hour: number
  minute: number
}

const formatterCache = new Map<string, Intl.DateTimeFormat>()

function getFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timezone)
  if (fmt === undefined) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
    formatterCache.set(timezone, fmt)
  }
  return fmt
}

function getZonedTimeParts(ms: number, timezone: string): ZonedTimeParts {
  const parts = getFormatter(timezone).formatToParts(new Date(ms))
  let weekday = 0
  let hour = 0
  let minute = 0
  for (const part of parts) {
    if (part.type === 'weekday') {
      weekday = WEEKDAY_MAP[part.value] ?? 0
    } else if (part.type === 'hour') {
      const parsed = Number.parseInt(part.value, 10)
      hour = Number.isNaN(parsed) ? 0 : parsed % 24
    } else if (part.type === 'minute') {
      const parsed = Number.parseInt(part.value, 10)
      minute = Number.isNaN(parsed) ? 0 : parsed
    }
  }
  return { weekday, hour, minute }
}

function isHourInAllowedWindow(hour: number, startHour: number, endHour: number): boolean {
  if (startHour === endHour) return true
  if (startHour < endHour) return hour >= startHour && hour < endHour
  return hour >= startHour || hour < endHour
}

function isTimestampInAllowedWindow(ms: number, win: MissionTimeGateWindow): boolean {
  const tz = win.timezone ?? 'UTC'
  const parts = getZonedTimeParts(ms, tz)
  if (
    win.daysOfWeek !== undefined &&
    win.daysOfWeek.length > 0 &&
    !win.daysOfWeek.includes(parts.weekday)
  ) {
    return false
  }
  return isHourInAllowedWindow(parts.hour, win.startHour, win.endHour)
}

/**
 * 确定性计算时间门禁下一次允许放行的 ISO 时间戳：
 * - 若当前时刻 `now` 已满足 `notBefore` 与 `allowedWindow`，返回 `null`（可立即 0-Token 放行）；
 * - 否则返回首个同时满足 `notBefore`、`daysOfWeek` 与 `[startHour, endHour)`（支持跨午夜与 IANA 时区）的 ISO 时间戳。
 */
export function computeNextTimeGateDueAt(
  timeGate: MissionTimeGate,
  now: Date = new Date(),
): string | null {
  const nowMs = now.getTime()
  const notBeforeMs = timeGate.notBefore !== undefined ? Date.parse(timeGate.notBefore) : Number.NaN
  const candidateMs = Number.isFinite(notBeforeMs) && notBeforeMs > nowMs ? notBeforeMs : nowMs

  const win = timeGate.allowedWindow
  if (win === undefined) {
    return candidateMs <= nowMs ? null : new Date(candidateMs).toISOString()
  }

  if (isTimestampInAllowedWindow(candidateMs, win)) {
    return candidateMs <= nowMs ? null : new Date(candidateMs).toISOString()
  }

  const startMinMs = Math.ceil(candidateMs / MINUTE_MS) * MINUTE_MS
  if (isTimestampInAllowedWindow(startMinMs, win)) {
    return new Date(startMinMs).toISOString()
  }

  const stepMs = STEP_MINUTES * MINUTE_MS
  const maxSteps = Math.ceil((MAX_SEARCH_DAYS * 24 * 60) / STEP_MINUTES)
  let prevMs = startMinMs
  for (let i = 1; i <= maxSteps; i += 1) {
    const probeMs = startMinMs + i * stepMs
    if (isTimestampInAllowedWindow(probeMs, win)) {
      // 在 (prevMs, probeMs] 内按分钟二分查找最早放行分钟
      let lo = Math.floor(prevMs / MINUTE_MS) + 1
      let hi = Math.floor(probeMs / MINUTE_MS)
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2)
        if (isTimestampInAllowedWindow(mid * MINUTE_MS, win)) {
          hi = mid
        } else {
          lo = mid + 1
        }
      }
      return new Date(lo * MINUTE_MS).toISOString()
    }
    prevMs = probeMs
  }

  // 理论上合法 daysOfWeek（1..7）必在 7 天内命中；兜底返回 24 小时后复查
  return new Date(candidateMs + 24 * 60 * MINUTE_MS).toISOString()
}

/** 判断阶段是否为 0-Token 时间门禁阶段。 */
export function isTimeGateMissionStage(
  stage: Pick<MissionStage, 'kind'> | Pick<MissionStageInput, 'kind'>,
): boolean {
  return stage.kind === 'time_gate'
}

/** 计算 `INPLACE_LOCKED` 跨 Mission 自动退避兜底间隔（30s -> 60s -> 120s -> 240s -> 300s 有界封顶）。 */
export function computeInplaceBackoffMs(attempt: number): number {
  const safeAttempt = Math.max(1, Math.floor(attempt))
  const raw = INPLACE_BACKOFF_MIN_MS * 2 ** (safeAttempt - 1)
  return Math.min(INPLACE_BACKOFF_MAX_MS, Math.max(INPLACE_BACKOFF_MIN_MS, raw))
}

/** 构造时间门禁等待原因文案（≤300 字）。 */
export function formatTimeGateWaitingReason(
  stage: Pick<MissionStage, 'title' | 'timeGate'>,
  dueAt: string,
): string {
  const reason = stage.timeGate?.reason?.trim()
  const suffix = reason !== undefined && reason.length > 0 ? `（${reason}）` : ''
  return `时间门禁「${stage.title}」等待至 ${dueAt}${suffix}`.slice(0, 300)
}

/** 构造 `INPLACE_LOCKED` 退避等待原因文案（≤300 字）。 */
export function formatInplaceBackoffWaitingReason(
  stageTitle: string,
  holderChatId: string,
  holderTitle: string,
  retryAtIso: string,
): string {
  const holderLabel = holderTitle !== holderChatId ? `「${holderTitle}」(${holderChatId})` : holderChatId
  return `阶段「${stageTitle}」等待原地工作区锁释放（持锁任务 ${holderLabel}），预计释放后立即重试或于 ${retryAtIso} 兜底重试`.slice(
    0,
    300,
  )
}
