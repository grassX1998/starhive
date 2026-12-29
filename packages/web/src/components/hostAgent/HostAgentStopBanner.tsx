import type { HostAgentStopKind, HostAgentUsage } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { formatTokenCount } from '../chat/formatTokens'
import styles from './HostAgentView.module.css'

export interface FormattedUsageBadge {
  label: string
  title: string
}

/** 紧凑格式化毫秒耗时（如 1.2s / 45s / 2m 15s）。 */
export function formatDurationCompact(ms: number): string {
  if (ms < 1_000) return `${Math.max(1, Math.round(ms))}ms`
  if (ms < 10_000) return `${(ms / 1_000).toFixed(1)}s`
  const totalSec = Math.round(ms / 1_000)
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  if (mins === 0) return `${secs}s`
  if (secs === 0) return `${mins}m`
  return `${mins}m ${secs}s`
}

/** 格式化单轮 Token 徽章：多步累计时同时展示步数、耗时与末步上下文水位，避免被累计值误导。 */
export function formatUsageBadge(usage: HostAgentUsage | undefined): FormattedUsageBadge | null {
  if (!usage) return null
  if (usage.inputTokens === 0 && usage.outputTokens === 0) return null
  const parts: string[] = [
    `↑${formatTokenCount(usage.inputTokens)} ↓${formatTokenCount(usage.outputTokens)}`,
  ]
  const titleParts: string[] = [
    `累计输入 ${usage.inputTokens.toLocaleString()}，累计输出 ${usage.outputTokens.toLocaleString()}`,
  ]
  if (usage.steps !== undefined && usage.steps > 1) {
    parts.push(`${usage.steps} 步`)
    titleParts.unshift(`本轮共 ${usage.steps} 步 LLM 请求`)
    if (usage.lastInputTokens !== undefined && usage.lastInputTokens > 0) {
      parts.push(`末步上下文 ${formatTokenCount(usage.lastInputTokens)}`)
      titleParts.push(`末步单次上下文 ${usage.lastInputTokens.toLocaleString()} tokens`)
    }
  }
  if (usage.durationMs !== undefined && usage.durationMs > 0) {
    const dur = formatDurationCompact(usage.durationMs)
    parts.push(dur)
    titleParts.push(`耗时 ${dur}`)
  }
  if (usage.cacheReadTokens && usage.cacheReadTokens > 0) {
    const denom = usage.inputTokens + usage.cacheReadTokens + (usage.cacheWriteTokens ?? 0)
    const pct = denom > 0 ? Math.round((usage.cacheReadTokens / denom) * 100) : 0
    if (pct > 0) {
      parts.push(`缓存 ${pct}%`)
      titleParts.push(`缓存命中 ${pct}%（${usage.cacheReadTokens.toLocaleString()} tokens）`)
    }
  }
  return {
    label: parts.join(' · '),
    title: titleParts.join('；'),
  }
}

const STOP_KIND_COPY: Record<Exclude<HostAgentStopKind, 'normal'>, string> = {
  max_steps: '已达本轮最大工具步数上限，以上为阶段性总结',
  budget_exceeded: '已达本轮耗时或有效 Token 预算上限，以上为阶段性总结',
  loop_broken: '检测到重复工具调用、停滞空转或连续工具报错，已提前停止循环',
  max_tokens: '回复已达单次输出长度上限，可能未完全展示',
  empty_fallback: '模型本轮未返回有效正文内容',
}

export function continuePromptForStopKind(stopKind: HostAgentStopKind): string {
  if (stopKind === 'max_tokens') return '请继续输出剩余内容'
  return '请继续完成上一轮未尽的排查与总结'
}

export interface HostAgentStopBannerProps {
  stopKind: HostAgentStopKind
  stopDetail?: string
  usage?: HostAgentUsage
  showContinue: boolean
  disabled?: boolean
  queued?: boolean
  onContinue?: (stopKind: HostAgentStopKind) => void
}

/** 非 normal 收尾态的温和提示条，展示真实终止原因与步数/耗时统计，支持末条消息一键「继续」。 */
export function HostAgentStopBanner({
  stopKind,
  stopDetail,
  usage,
  showContinue,
  disabled,
  queued,
  onContinue,
}: HostAgentStopBannerProps): ReactNode {
  if (stopKind === 'normal') return null
  const trimmedDetail = stopDetail?.trim()
  const text = trimmedDetail && trimmedDetail.length > 0 ? trimmedDetail : STOP_KIND_COPY[stopKind]
  const metaParts: string[] = []
  if (usage?.steps !== undefined && usage.steps > 0) {
    metaParts.push(`${usage.steps} 步`)
  }
  if (usage?.durationMs !== undefined && usage.durationMs > 0) {
    metaParts.push(formatDurationCompact(usage.durationMs))
  }
  return (
    <div
      className={styles.stopBanner}
      data-testid="host-agent-stop-banner"
      data-stop-kind={stopKind}
      role="status"
    >
      <span className={styles.stopBannerDot} aria-hidden="true" />
      <span className={styles.stopBannerText}>{text}</span>
      {metaParts.length > 0 ? (
        <span className={styles.stopBannerMeta} data-testid="host-agent-stop-meta">
          {metaParts.join(' · ')}
        </span>
      ) : null}
      {showContinue && onContinue !== undefined ? (
        <button
          type="button"
          className={styles.stopBannerBtn}
          data-testid="host-agent-continue-btn"
          data-queued={queued === true ? 'true' : undefined}
          disabled={disabled === true || queued === true}
          onClick={() => onContinue(stopKind)}
        >
          {queued === true ? '已排队' : '继续'}
        </button>
      ) : null}
    </div>
  )
}
