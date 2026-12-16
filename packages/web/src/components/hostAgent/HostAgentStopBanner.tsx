import type { HostAgentStopKind, HostAgentUsage } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { formatTokenCount } from '../chat/formatTokens'
import styles from './HostAgentView.module.css'

export interface FormattedUsageBadge {
  label: string
  title: string
}

/** 格式化单轮 Token 徽章：多步累计时同时展示步数与末步上下文水位，避免被累计值误导。 */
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
  loop_broken: '检测到重复工具调用或连续工具报错，已提前停止循环',
  max_tokens: '回复已达单次输出长度上限，可能未完全展示',
  empty_fallback: '模型本轮未返回有效正文内容',
}

export function continuePromptForStopKind(stopKind: HostAgentStopKind): string {
  if (stopKind === 'max_tokens') return '请继续输出剩余内容'
  return '请继续完成上一轮未尽的排查与总结'
}

export interface HostAgentStopBannerProps {
  stopKind: HostAgentStopKind
  showContinue: boolean
  disabled?: boolean
  onContinue?: (stopKind: HostAgentStopKind) => void
}

/** 非 normal 收尾态的温和提示条，支持末条消息一键「继续」。 */
export function HostAgentStopBanner({
  stopKind,
  showContinue,
  disabled,
  onContinue,
}: HostAgentStopBannerProps): ReactNode {
  if (stopKind === 'normal') return null
  const text = STOP_KIND_COPY[stopKind]
  return (
    <div
      className={styles.stopBanner}
      data-testid="host-agent-stop-banner"
      data-stop-kind={stopKind}
      role="status"
    >
      <span className={styles.stopBannerDot} aria-hidden="true" />
      <span className={styles.stopBannerText}>{text}</span>
      {showContinue && onContinue !== undefined ? (
        <button
          type="button"
          className={styles.stopBannerBtn}
          data-testid="host-agent-continue-btn"
          disabled={disabled === true}
          onClick={() => onContinue(stopKind)}
        >
          继续
        </button>
      ) : null}
    </div>
  )
}
