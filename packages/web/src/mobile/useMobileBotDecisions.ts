import type {
  ChatApprovalDecision,
  HostAgentPendingDecision,
  HostAgentReplyContext,
  HostAgentScope,
  HostAgentTaskConfirmation,
} from '@starhive/protocol'
import { useCallback, useMemo, useState } from 'react'

import {
  buildConfirmationReplyContext,
  classifyConfirmationQuickAction,
  type HostAgentConfirmationActionsBundle,
} from '../components/hostAgent/HostAgentConfirmationActions'
import type { HostAgentSessionState } from '../components/hostAgent/useHostAgentSession'
import type { UiConnection } from '../conn/UiConnection'
import type { ClientBridge } from '../lib/clientBridge'
import { buildMobileBotConfirmationActions } from './MobileBotChatPane'
import { classifyHostAttentionBatchAction } from './mobileShellHelpers'

export interface UseMobileBotDecisionsParams {
  connection: UiConnection | null
  adaptedConn: UiConnection | null
  hostDeviceId: string
  scope: HostAgentScope
  online: boolean
  canWrite: boolean
  isRunning: boolean
  sending: boolean
  setSending: (value: boolean) => void
  session: HostAgentSessionState
  fallbackConfirmations?: readonly HostAgentTaskConfirmation[] | undefined
  bridge: ClientBridge
  pinToBottom: () => void
  startReply: (replyTo: HostAgentReplyContext) => void
  setDraft: (value: string) => void
  openChatPane: () => void
  focusComposer: () => void
  onToast: (message: string) => void
}

/**
 * 封装移动端 Bot 工作区的待决策（审批/提问）与待确认事项状态与提交动作，
 * 严守权威真源（`session.board !== null` 时绝不回退旧缓存）与 Fail-Closed 安全校验。
 */
export function useMobileBotDecisions(params: UseMobileBotDecisionsParams) {
  const {
    connection,
    adaptedConn,
    hostDeviceId,
    scope,
    online,
    canWrite,
    isRunning,
    sending,
    setSending,
    session,
    fallbackConfirmations,
    bridge,
    pinToBottom,
    startReply,
    setDraft,
    openChatPane,
    focusComposer,
    onToast,
  } = params

  const [confirmBusy, setConfirmBusy] = useState(false)
  const [confirmingItemId, setConfirmingItemId] = useState<string | null>(null)
  const [busyDecisionKey, setBusyDecisionKey] = useState<string | null>(null)

  const pendingDecisions = useMemo<readonly HostAgentPendingDecision[]>(
    () => session.board?.pendingDecisions ?? [],
    [session.board],
  )

  const effectiveConfirmations = useMemo<readonly HostAgentTaskConfirmation[]>(() => {
    if (session.board !== null && session.board !== undefined) {
      return session.board.pendingTaskConfirmations ?? []
    }
    return fallbackConfirmations ?? []
  }, [fallbackConfirmations, session.board])

  const confirmBatch = useMemo(
    () => classifyHostAttentionBatchAction(effectiveConfirmations),
    [effectiveConfirmations],
  )
  const pendingConfirmCount =
    confirmBatch.explicit.length + confirmBatch.prefill.length + confirmBatch.blockedCount
  const totalPendingCount = pendingDecisions.length + pendingConfirmCount

  const handleApproveDecision = useCallback(
    async (item: HostAgentPendingDecision, decision: ChatApprovalDecision): Promise<void> => {
      if (connection === null || !online || !canWrite || busyDecisionKey !== null) return
      const key = `${item.chatId}:${item.requestId}`
      setBusyDecisionKey(key)
      try {
        await connection.approveChat(
          item.deviceId ?? hostDeviceId,
          item.chatId,
          item.requestId,
          decision,
        )
        bridge.haptic(decision === 'reject' ? 'warning' : 'success')
        onToast(
          decision === 'once'
            ? '已放行本次审批'
            : decision === 'session'
              ? '已设置为本会话允许'
              : '已拒绝该审批',
        )
        await session.reloadAll()
      } catch (err) {
        onToast(err instanceof Error ? err.message : '审批提交失败')
      } finally {
        setBusyDecisionKey(prev => (prev === key ? null : prev))
      }
    },
    [bridge, busyDecisionKey, canWrite, connection, hostDeviceId, onToast, online, session],
  )

  const handleAnswerDecision = useCallback(
    async (item: HostAgentPendingDecision, answers: Record<string, string[]>): Promise<void> => {
      if (connection === null || !online || !canWrite || busyDecisionKey !== null) return
      const key = `${item.chatId}:${item.requestId}`
      setBusyDecisionKey(key)
      try {
        await connection.chatAnswer(item.deviceId ?? hostDeviceId, item.chatId, item.requestId, {
          answers,
        })
        bridge.haptic('success')
        onToast('已提交回答')
        await session.reloadAll()
      } catch (err) {
        onToast(err instanceof Error ? err.message : '回答提交失败')
      } finally {
        setBusyDecisionKey(prev => (prev === key ? null : prev))
      }
    },
    [bridge, busyDecisionKey, canWrite, connection, hostDeviceId, onToast, online, session],
  )

  const handleCancelDecision = useCallback(
    async (item: HostAgentPendingDecision): Promise<void> => {
      if (connection === null || !online || !canWrite || busyDecisionKey !== null) return
      const key = `${item.chatId}:${item.requestId}`
      setBusyDecisionKey(key)
      try {
        await connection.chatAnswer(item.deviceId ?? hostDeviceId, item.chatId, item.requestId, {
          cancel: true,
        })
        bridge.haptic('light')
        onToast('已跳过提问')
        await session.reloadAll()
      } catch (err) {
        onToast(err instanceof Error ? err.message : '跳过提问失败')
      } finally {
        setBusyDecisionKey(prev => (prev === key ? null : prev))
      }
    },
    [bridge, busyDecisionKey, canWrite, connection, hostDeviceId, onToast, online, session],
  )

  const handleConfirmSingle = useCallback(
    async (item: HostAgentTaskConfirmation): Promise<void> => {
      if (!online || !canWrite || adaptedConn === null || confirmBusy || isRunning) return
      const quick = classifyConfirmationQuickAction(item)
      if (quick.kind !== 'explicit') return
      setConfirmBusy(true)
      setConfirmingItemId(item.id)
      pinToBottom()
      try {
        await adaptedConn.hostAgent.send(
          hostDeviceId,
          scope,
          quick.prompt,
          undefined,
          buildConfirmationReplyContext(item),
        )
        bridge.haptic('success')
        onToast(`已确认：${item.taskRef.title}`)
        await session.reloadAll()
      } catch (err) {
        onToast(err instanceof Error ? err.message : '确认发送失败')
      } finally {
        setConfirmBusy(false)
        setConfirmingItemId(null)
      }
    },
    [adaptedConn, bridge, canWrite, confirmBusy, hostDeviceId, isRunning, onToast, online, pinToBottom, scope, session],
  )

  const handleConfirmRecommendedAll = useCallback(async (): Promise<void> => {
    if (
      !online ||
      !canWrite ||
      adaptedConn === null ||
      confirmBusy ||
      isRunning ||
      confirmBatch.explicit.length === 0
    ) {
      return
    }
    setConfirmBusy(true)
    try {
      for (const { item, action } of confirmBatch.explicit) {
        await adaptedConn.hostAgent.send(
          hostDeviceId,
          scope,
          action.prompt,
          undefined,
          buildConfirmationReplyContext(item),
        )
      }
      bridge.haptic('success')
      onToast(`已按推荐确认 ${confirmBatch.explicit.length} 项`)
      await session.reloadAll()
    } catch (err) {
      onToast(err instanceof Error ? err.message : '推荐确认发送失败')
    } finally {
      setConfirmBusy(false)
    }
  }, [
    adaptedConn,
    bridge,
    canWrite,
    confirmBatch.explicit,
    confirmBusy,
    hostDeviceId,
    isRunning,
    onToast,
    online,
    scope,
    session,
  ])

  const handlePrefillConfirmation = useCallback(
    (prompt: string, replyTo?: HostAgentReplyContext): void => {
      if (replyTo !== undefined) startReply(replyTo)
      setDraft(prompt)
      openChatPane()
      focusComposer()
    },
    [focusComposer, openChatPane, setDraft, startReply],
  )

  const handleReplyConfirmation = useCallback(
    (replyTo: HostAgentReplyContext): void => {
      startReply(replyTo)
      openChatPane()
      focusComposer()
    },
    [focusComposer, openChatPane, startReply],
  )

  const confirmationActions = useMemo<HostAgentConfirmationActionsBundle>(
    () =>
      buildMobileBotConfirmationActions({
        items: effectiveConfirmations,
        online: online && adaptedConn !== null,
        isRunning,
        sending,
        setSending,
        pinToBottom,
        onHaptic: () => bridge.haptic('light'),
        onToast,
        sendConfirm: (prompt, replyTo) =>
          adaptedConn!.hostAgent.send(hostDeviceId, scope, prompt, undefined, replyTo),
        startReply,
        setDraft,
        openChatPane,
        focusComposer,
      }),
    [
      adaptedConn,
      bridge,
      effectiveConfirmations,
      focusComposer,
      hostDeviceId,
      isRunning,
      onToast,
      online,
      openChatPane,
      pinToBottom,
      scope,
      sending,
      setDraft,
      setSending,
      startReply,
    ],
  )

  return {
    pendingDecisions,
    effectiveConfirmations,
    confirmBatch,
    pendingConfirmCount,
    totalPendingCount,
    confirmBusy,
    confirmingItemId,
    busyDecisionKey,
    confirmationActions,
    handleApproveDecision,
    handleAnswerDecision,
    handleCancelDecision,
    handleConfirmSingle,
    handleConfirmRecommendedAll,
    handlePrefillConfirmation,
    handleReplyConfirmation,
  }
}
