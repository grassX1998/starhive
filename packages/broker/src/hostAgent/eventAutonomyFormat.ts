import { projectDisplayName } from '@starhive/protocol'

import { fenceUntrustedContent, sanitizeUntrustedText } from '../shared/untrustedFence.js'
import type { HostControlEvent } from './eventBus.js'

/**
 * 从一批触发事件中汇总去重后的污点来源：
 * - 透传各事件上的 `taintSources`；
 * - 强制将 `task.ci_failed` 视为 tainted（CI 失败仍由现有 autoFixCi 闭环处理，Bot 不在后台另派任务）。
 */
export function collectEventBatchTaintSources(
  events: readonly HostControlEvent[] | undefined,
): string[] {
  if (events === undefined || events.length === 0) return []
  const out: string[] = []
  const push = (src: string): void => {
    const trimmed = src.trim()
    if (trimmed.length > 0 && !out.includes(trimmed)) out.push(trimmed)
  }
  for (const ev of events) {
    if (ev.source === 'task.ci_failed') push('ci_failed')
    if (ev.taintSources !== undefined) {
      for (const src of ev.taintSources) push(src)
    }
  }
  return out
}

/** 从一批触发事件中提取最大的事件链自动派发深度（缺省 0）。 */
export function resolveEventBatchAutoChainDepth(
  events: readonly HostControlEvent[] | undefined,
): number {
  if (events === undefined || events.length === 0) return 0
  let maxDepth = 0
  for (const ev of events) {
    if (typeof ev.autoChainDepth === 'number' && Number.isFinite(ev.autoChainDepth)) {
      if (ev.autoChainDepth > maxDepth) maxDepth = Math.trunc(ev.autoChainDepth)
    }
  }
  return maxDepth
}

function shouldFenceEventSummary(ev: HostControlEvent): boolean {
  if ((ev.taintSources?.length ?? 0) > 0) return true
  if (ev.source === 'task.ci_failed') return true
  if (ev.deviceId !== undefined) return true
  return (
    ev.source === 'task.error' ||
    ev.source === 'task.decision_needed' ||
    ev.source === 'task.delivery_paused' ||
    ev.source === 'trigger.fired' ||
    ev.source === 'bot.delegation_completed'
  )
}

function eventFenceSource(ev: HostControlEvent): string {
  if (ev.source === 'task.ci_failed') return 'ci_log'
  if (ev.deviceId !== undefined) return 'remote_output'
  if (ev.source === 'trigger.fired') return 'trigger_output'
  if ((ev.taintSources?.length ?? 0) > 0) return 'external_text'
  return 'external_text'
}

/**
 * 为 event Turn 构造经过清洗与外部内容围栏隔离的事件摘要，防止 PR 评论、CI 日志、远端输出等夹带 Prompt Injection 劫持控制面。
 */
export function formatEventBatchForPrompt(
  events: readonly HostControlEvent[],
  options: { nonce?: string } = {},
): { text: string; taintSources: string[]; hasFencedExternalContent: boolean } {
  const taintSources = collectEventBatchTaintSources(events)
  let hasFencedExternalContent = false
  let noticeAttached = false

  const lines = events.map((ev, index) => {
    const prefix = events.length > 1 ? `${index + 1}. ` : ''
    const projTag = ev.projectPath !== undefined ? `[${projectDisplayName(ev.projectPath)}] ` : ''
    const devTag =
      ev.deviceId !== undefined ? `[远端:${ev.deviceHostname ?? ev.deviceId}] ` : ''
    const taintTag =
      ev.source === 'task.ci_failed' || (ev.taintSources?.length ?? 0) > 0
        ? '[TAINTED] '
        : ''
    if (shouldFenceEventSummary(ev)) {
      hasFencedExternalContent = true
      const fenced = fenceUntrustedContent(ev.summary, {
        source: eventFenceSource(ev),
        label: ev.chatId !== undefined ? `${ev.source}:${ev.chatId}` : ev.source,
        maxChars: 2000,
        stripMarkdownInjectionVectors: true,
        includeNotice: !noticeAttached,
        ...(options.nonce !== undefined ? { nonce: options.nonce } : {}),
      })
      noticeAttached = true
      return `${prefix}[${ev.source}] ${taintTag}${devTag}${projTag}\n${fenced}`
    }
    const cleanSummary = sanitizeUntrustedText(ev.summary, {
      maxChars: 2000,
      stripMarkdownInjectionVectors: true,
    })
    return `${prefix}[${ev.source}] ${devTag}${projTag}${cleanSummary}`
  })

  return {
    text: lines.join('\n'),
    taintSources,
    hasFencedExternalContent,
  }
}
