import type {
  HostAgentModelOption,
  HostAgentModelSelection,
  HostAgentUsage,
  ModelProtocol,
} from '@starhive/protocol'

import type { ContextRingTurnStats } from '../chat/ContextRing'

/** 根据用户显式选择或路由结果解析当前生效模型的协议类型。 */
export function resolveHostModelProtocol(
  models: readonly HostAgentModelOption[],
  selection: HostAgentModelSelection | undefined,
  resolvedProviderId: string | undefined,
  resolvedModel: string | undefined,
): ModelProtocol | undefined {
  if (selection?.providerId && selection.model) {
    const matched = models.find(
      m => m.providerId === selection.providerId && m.model === selection.model,
    )
    if (matched) return matched.protocol
  }
  if (resolvedProviderId && resolvedModel) {
    const matched = models.find(
      m => m.providerId === resolvedProviderId && m.model === resolvedModel,
    )
    if (matched) return matched.protocol
  }
  if (resolvedModel) {
    const matched = models.find(m => m.model === resolvedModel)
    if (matched) return matched.protocol
  }
  return undefined
}

/** 统一 Anthropic（input_tokens 不含缓存）与 OpenAI（prompt_tokens 含缓存）口径，区分末步上下文与本轮累计输入。 */
export function computeHostTurnStats(
  usage: HostAgentUsage | undefined,
  protocol: ModelProtocol | undefined,
): ContextRingTurnStats | undefined {
  if (usage === undefined) return undefined
  const isAnthropicStyle =
    protocol === 'anthropic-messages' ||
    (protocol === undefined &&
      (usage.cacheWriteTokens !== undefined ||
        (usage.lastInputTokens !== undefined &&
          (usage.steps ?? 1) <= 1 &&
          usage.lastInputTokens > usage.inputTokens)))
  const cumulativeInputTokens = isAnthropicStyle
    ? usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
    : usage.inputTokens
  const lastInputTokens =
    usage.lastInputTokens ?? ((usage.steps ?? 1) <= 1 ? cumulativeInputTokens : undefined)
  return {
    ...(lastInputTokens !== undefined ? { lastInputTokens } : {}),
    ...(usage.steps !== undefined ? { steps: usage.steps } : {}),
    cumulativeInputTokens,
  }
}
