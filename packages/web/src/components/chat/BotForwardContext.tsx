import type { BotDefinition } from '@starhive/protocol'
import { createContext, useCallback, useMemo, useRef, useState } from 'react'

import { botDraftKey, mergeForwardDraft, readChatDraft, writeChatDraft } from '../../state/persistence'

export interface BotForwardTarget {
  id: string
  name: string
  avatar?: string
  hostDeviceId: string
  hostOnline: boolean
}

export interface BotForwardContextValue {
  bots: readonly BotForwardTarget[]
  onForwardToBot: (botId: string, text: string) => void
}

export interface PendingBotForward {
  botId: string
  text: string
  seq: number
}

/**
 * 跨 Bot 转发路由上下文：
 * - 有 Provider 时，`ForwardBlock` 可识别目标 Bot 状态并执行「安全预填草稿 + 切换视图」（绝不自动发送）；
 * - 无 Provider 时自动降级为纯复制卡片。
 */
export const BotForwardContext = createContext<BotForwardContextValue | null>(null)

export function useBotForwardController({
  bots,
  offlineBotIds,
  activateBot,
  onToast,
}: {
  bots: readonly BotDefinition[]
  offlineBotIds: ReadonlySet<string>
  activateBot: (botId: string) => void
  onToast: (message: string) => void
}): {
  contextValue: BotForwardContextValue
  pendingForward: PendingBotForward | null
  consumePendingForward: (seq: number) => void
} {
  const [pendingForward, setPendingForward] = useState<PendingBotForward | null>(null)
  const seqRef = useRef(0)

  const targets = useMemo<readonly BotForwardTarget[]>(
    () =>
      bots.map(bot => ({
        id: bot.id,
        name: bot.name,
        ...(bot.avatar !== undefined ? { avatar: bot.avatar } : {}),
        hostDeviceId: bot.hostDeviceId,
        hostOnline: !offlineBotIds.has(bot.id),
      })),
    [bots, offlineBotIds],
  )

  const targetsRef = useRef(targets)
  targetsRef.current = targets

  const onForwardToBot = useCallback(
    (botId: string, text: string) => {
      const target = targetsRef.current.find(item => item.id === botId)
      if (target === undefined) {
        onToast(`未找到目标 Bot（${botId}）`)
        return
      }
      const trimmed = text.trim()
      if (trimmed === '') return

      const key = botDraftKey(target.id)
      const existing = readChatDraft(key)
      const { nextDraft, appended } = mergeForwardDraft(existing, trimmed)
      writeChatDraft(key, nextDraft)

      seqRef.current += 1
      setPendingForward({ botId: target.id, text: nextDraft, seq: seqRef.current })
      activateBot(target.id)

      const offlineNote = target.hostOnline ? '' : '（目标宿主当前离线）'
      if (appended) {
        onToast(`已追加至「${target.name}」的草稿末尾${offlineNote}，请核对后手动发送`)
      } else {
        onToast(`已填充至「${target.name}」输入框${offlineNote}，请核对后手动发送`)
      }
    },
    [activateBot, onToast],
  )

  const consumePendingForward = useCallback((seq: number) => {
    setPendingForward(current => (current?.seq === seq ? null : current))
  }, [])

  const contextValue = useMemo<BotForwardContextValue>(
    () => ({ bots: targets, onForwardToBot }),
    [targets, onForwardToBot],
  )

  return { contextValue, pendingForward, consumePendingForward }
}
