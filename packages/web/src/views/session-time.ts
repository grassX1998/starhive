/**
 * Session timestamps render in the **browser's local timezone** (docs/21
 * §1.3: 会话时间按本机时区显示). `Date#toISOString` slices are UTC and were
 * the v3 bug this module replaces.
 */

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** Local `MM-DD HH:mm` used by the session header metadata. */
export function formatLocalTime(ms: number): string {
  if (!Number.isFinite(ms)) return ''
  const date = new Date(ms)
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

/** Local `YYYY-MM-DD` used by the row date tag (data font). */
export function formatLocalDate(ms: number): string {
  if (!Number.isFinite(ms)) return ''
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}
