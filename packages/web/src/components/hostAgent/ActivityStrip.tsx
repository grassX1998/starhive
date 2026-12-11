import type { HostAgentTranscriptEntry } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import styles from './HostAgentView.module.css'

export type SystemEventEntry = Extract<HostAgentTranscriptEntry, { kind: 'system_event' }>

interface ParsedActivity {
  key: string
  tag: string
  tone: 'warn' | 'ok' | 'err' | 'neutral'
  taskTitle?: string
  chatId?: string
  text: string
  at: string
}

const SOURCE_META: Record<string, { tag: string; tone: ParsedActivity['tone'] }> = {
  'task.decision_needed': { tag: '待拍板', tone: 'warn' },
  'task.decision_resolved': { tag: '已处理', tone: 'ok' },
  'task.completed': { tag: '已完成', tone: 'ok' },
  'task.pr_merged': { tag: '已合并', tone: 'ok' },
  'task.auto_archived': { tag: '已自动回收', tone: 'ok' },
  'task.ci_failed': { tag: 'CI 失败', tone: 'err' },
  'task.delivery_paused': { tag: '交付暂停', tone: 'warn' },
  'task.error': { tag: '异常', tone: 'err' },
  'proposal.created': { tag: '新提案', tone: 'warn' },
  'cron.failed': { tag: '定时任务异常', tone: 'err' },
  'cron.reported': { tag: '定时任务汇报', tone: 'neutral' },
}

function parseLinesFromSummary(entry: SystemEventEntry): ParsedActivity[] {
  const rawLines = entry.summary
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)

  const lines = rawLines.length > 0 ? rawLines : [entry.summary]
  return lines.map((line, idx) => {
    // 去掉批处理序号（如 "1. "）及重复前缀（如 "[task.decision_needed] "）
    let cleaned = line.replace(/^\d+\.\s*/, '')
    let source = entry.source
    const srcMatch = /^\[([a-z0-9_.-]+)\]\s*/i.exec(cleaned)
    if (srcMatch !== null) {
      source = srcMatch[1]!
      cleaned = cleaned.slice(srcMatch[0].length)
    }
    const meta = SOURCE_META[source] ?? { tag: '动态', tone: 'neutral' as const }

    // 提取「任务名」(chatId) 并隐藏协议内部 ID（如 (question:xxx) / (approval:xxx)）
    let taskTitle: string | undefined
    let chatId: string | undefined
    const taskMatch = /^任务「([^」]+)」\(([a-z0-9_-]+)\)\s*/i.exec(cleaned)
    if (taskMatch !== null) {
      taskTitle = taskMatch[1]
      chatId = taskMatch[2]
      cleaned = cleaned.slice(taskMatch[0].length)
    }
    cleaned = cleaned
      .replace(/[（(](?:question|approval):[^)）]+[)）]/g, '')
      .replace(/[（(]reason=done[)）]/g, '')
      .replace(/^\s*[:：]\s*/, '')
      .trim()

    return {
      key: `${entry.seq}-${idx}`,
      tag: meta.tag,
      tone: meta.tone,
      ...(taskTitle !== undefined ? { taskTitle } : {}),
      ...(chatId !== undefined ? { chatId } : {}),
      text: cleaned || entry.summary,
      at: entry.at,
    }
  })
}

function formatShortTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export interface ActivityStripProps {
  events: readonly SystemEventEntry[]
  onOpenTask?: (chatId: string) => void
}

/** 将连续的 system_event 折叠为紧凑清爽的「子任务动态」轨迹条，消除原始协议日志噪音。 */
export function ActivityStrip(props: ActivityStripProps): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const items = props.events.flatMap(parseLinesFromSummary)
  if (items.length === 0) return null

  const latest = items[items.length - 1]!
  const summaryLead = latest.taskTitle ? `${latest.taskTitle} ${latest.text}` : latest.text

  return (
    <div className={styles.activityStrip} data-testid="host-agent-activity-strip">
      <button
        type="button"
        className={styles.activityToggle}
        aria-expanded={expanded}
        onClick={() => setExpanded(v => !v)}
      >
        <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
        <span className={styles.activitySummary}>
          子任务动态（{items.length}）· {summaryLead}
        </span>
        <span className={styles.activityTime}>{formatShortTime(latest.at)}</span>
      </button>

      {expanded ? (
        <div className={styles.activityList}>
          {items.map(item => (
            <div key={item.key} className={styles.activityItem}>
              <span
                className={`${styles.activityKind} ${
                  item.tone === 'warn'
                    ? styles.activityKindWarn
                    : item.tone === 'ok'
                      ? styles.activityKindOk
                      : item.tone === 'err'
                        ? styles.activityKindErr
                        : ''
                }`}
              >
                {item.tag}
              </span>
              <span className={styles.activityText}>
                {item.taskTitle !== undefined ? (
                  item.chatId !== undefined && props.onOpenTask !== undefined ? (
                    <button
                      type="button"
                      className={styles.activityLink}
                      onClick={() => props.onOpenTask?.(item.chatId!)}
                    >
                      {item.taskTitle}
                    </button>
                  ) : (
                    <strong>{item.taskTitle}</strong>
                  )
                ) : null}
                {item.taskTitle !== undefined ? ' ' : ''}
                {item.text}
              </span>
              <span className={styles.activityTime}>{formatShortTime(item.at)}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}
