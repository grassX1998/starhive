export interface FormattedSystemEventLine {
  badge: string
  text: string
}

const EVENT_SOURCE_LABELS: Record<string, string> = {
  'task.completed': '任务完成',
  'task.decision_needed': '待决策',
  'task.error': '任务异常',
  'task.ci_failed': 'CI 失败',
  'task.pr_merged': 'PR 已合并',
  'task.delivery_paused': '交付暂停',
  'proposal.created': '新提案',
  'cron.failed': '巡检异常',
  'cron.reported': '巡检汇报',
}

export function labelForEventSource(source: string): string {
  return EVENT_SOURCE_LABELS[source] ?? source
}

const NUMBERED_TAG_RE = /^\d+\.\s+\[([a-zA-Z0-9_.-]+)\]\s*(.*)$/
const LEADING_TAG_RE = /^\[([a-zA-Z0-9_.-]+)\]\s*(.*)$/

/**
 * 将 system_event 的 source 与 summary 规整为无重复前缀的展示行，
 * 同时兼容历史持久化记录中已携带 `[source]` 或 `1. [source]` 前缀的摘要。
 */
export function formatSystemEventLines(
  source: string,
  summary: string,
): FormattedSystemEventLine[] {
  const rawLines = summary
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0)
  if (rawLines.length === 0) {
    return [{ badge: labelForEventSource(source), text: '' }]
  }
  return rawLines.map(line => {
    const numbered = NUMBERED_TAG_RE.exec(line)
    if (numbered !== null) {
      return {
        badge: labelForEventSource(numbered[1]!),
        text: numbered[2]!.trim(),
      }
    }
    const leading = LEADING_TAG_RE.exec(line)
    if (leading !== null) {
      return {
        badge: labelForEventSource(leading[1]!),
        text: leading[2]!.trim(),
      }
    }
    return { badge: labelForEventSource(source), text: line }
  })
}
