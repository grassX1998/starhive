import type {
  ChatApprovalDecision,
  HostAgentPendingDecision,
  HostAgentReplyContext,
  HostAgentScope,
  HostAgentSendOutcome,
  HostAgentTaskConfirmation,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  buildConfirmationReplyContext,
  classifyConfirmationQuickAction,
  type HostAgentConfirmationActionsBundle,
} from '../components/hostAgent/HostAgentConfirmationActions'
import {
  buildQuickQueueSendOptions,
  formatQuickSendBatchToast,
  useQueuedConfirmations,
} from '../components/hostAgent/hostAgentQuickSend'
import type { HostAgentSessionState } from '../components/hostAgent/useHostAgentSession'
import type { UiConnection } from '../conn/UiConnection'
import { CHAT_UI } from '../copy'
import type { ClientBridge } from '../lib/clientBridge'
import { getAdaptedBotId } from '../chatCore'
import type { BotAdaptedConnection } from '../components/bot/botConnectionAdapter'
import { buildMobileBotConfirmationActions } from './MobileBotChatPane'
import { classifyHostAttentionBatchAction } from './mobileShellHelpers'

export interface UseMobileBotDecisionsParams {
  connection: UiConnection | null
  adaptedConn: BotAdaptedConnection | null
  hostDeviceId: string
  resolvedBotId?: string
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
    resolvedBotId,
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
  const activeScopeKeyRef = useRef(session.scopeKey)
  activeScopeKeyRef.current = session.scopeKey

  useEffect(() => {
    setConfirmBusy(false)
    setConfirmingItemId(null)
    setBusyDecisionKey(null)
  }, [session.scopeKey])

  const queuedConfirmations = useQueuedConfirmations(session.queue, session.scopeKey, isRunning)
  const canQueueSend = online && canWrite && adaptedConn !== null && (!isRunning || session.queueSupported)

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
      const originScopeKey = activeScopeKeyRef.current
      const key = `${item.chatId}:${item.requestId}`
      setBusyDecisionKey(key)
      try {
        await connection.approveChat(
          item.deviceId ?? hostDeviceId,
          item.chatId,
          item.requestId,
          decision,
        )
        if (activeScopeKeyRef.current !== originScopeKey) return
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
        if (activeScopeKeyRef.current === originScopeKey) {
          onToast(err instanceof Error ? err.message : '审批提交失败')
        }
      } finally {
        if (activeScopeKeyRef.current === originScopeKey) {
          setBusyDecisionKey(prev => (prev === key ? null : prev))
        }
      }
    },
    [bridge, busyDecisionKey, canWrite, connection, hostDeviceId, onToast, online, session],
  )

  const handleAnswerDecision = useCallback(
    async (item: HostAgentPendingDecision, answers: Record<string, string[]>): Promise<void> => {
      if (connection === null || !online || !canWrite || busyDecisionKey !== null) return
      const originScopeKey = activeScopeKeyRef.current
      const key = `${item.chatId}:${item.requestId}`
      setBusyDecisionKey(key)
      try {
        await connection.chatAnswer(item.deviceId ?? hostDeviceId, item.chatId, item.requestId, {
          answers,
        })
        if (activeScopeKeyRef.current !== originScopeKey) return
        bridge.haptic('success')
        onToast('已提交回答')
        await session.reloadAll()
      } catch (err) {
        if (activeScopeKeyRef.current === originScopeKey) {
          onToast(err instanceof Error ? err.message : '回答提交失败')
        }
      } finally {
        if (activeScopeKeyRef.current === originScopeKey) {
          setBusyDecisionKey(prev => (prev === key ? null : prev))
        }
      }
    },
    [bridge, busyDecisionKey, canWrite, connection, hostDeviceId, onToast, online, session],
  )

  const handleCancelDecision = useCallback(
    async (item: HostAgentPendingDecision): Promise<void> => {
      if (connection === null || !online || !canWrite || busyDecisionKey !== null) return
      const originScopeKey = activeScopeKeyRef.current
      const key = `${item.chatId}:${item.requestId}`
      setBusyDecisionKey(key)
      try {
        await connection.chatAnswer(item.deviceId ?? hostDeviceId, item.chatId, item.requestId, {
          cancel: true,
        })
        if (activeScopeKeyRef.current !== originScopeKey) return
        bridge.haptic('light')
        onToast('已跳过提问')
        await session.reloadAll()
      } catch (err) {
        if (activeScopeKeyRef.current === originScopeKey) {
          onToast(err instanceof Error ? err.message : '跳过提问失败')
        }
      } finally {
        if (activeScopeKeyRef.current === originScopeKey) {
          setBusyDecisionKey(prev => (prev === key ? null : prev))
        }
      }
    },
    [bridge, busyDecisionKey, canWrite, connection, hostDeviceId, onToast, online, session],
  )

  const handleConfirmSingle = useCallback(
    async (item: HostAgentTaskConfirmation): Promise<void> => {
      if (!canQueueSend || confirmBusy || queuedConfirmations.queuedIds.has(item.id)) return
      const quick = classifyConfirmationQuickAction(item)
      if (quick.kind !== 'explicit') return
      const originScopeKey = activeScopeKeyRef.current
      const originConn = adaptedConn
      const originBotId = resolvedBotId ?? getAdaptedBotId(originConn)
      setConfirmBusy(true)
      setConfirmingItemId(item.id)
      pinToBottom()
      try {
        const opts = buildQuickQueueSendOptions(session.queueSupported)
        const replyTo = buildConfirmationReplyContext(item)
        const res = await originConn.hostAgent.send(hostDeviceId, scope, quick.prompt, undefined, replyTo, opts)
        session.recordSendReceipt?.({ connection: originConn, scopeKey: originScopeKey, ...(originBotId !== undefined ? { resolvedBotId: originBotId } : {}), text: quick.prompt, replyTo, ...(opts !== undefined ? { delivery: opts.delivery, clientMessageId: opts.clientMessageId } : {}), res })
        if (activeScopeKeyRef.current !== originScopeKey) return
        const isQueued = res?.outcome === 'queued'
        if (isQueued && opts !== undefined) {
          queuedConfirmations.markQueued(item.id, opts.clientMessageId)
        }
        bridge.haptic('success')
        onToast(
          isQueued ? `已加入排队：${item.taskRef.title}` : `已确认：${item.taskRef.title}`,
        )
        if (!isQueued) await session.reloadAll()
      } catch (err) {
        if (activeScopeKeyRef.current === originScopeKey) {
          onToast(err instanceof Error ? err.message : '确认发送失败')
        }
      } finally {
        if (activeScopeKeyRef.current === originScopeKey) {
          setConfirmBusy(false)
          setConfirmingItemId(null)
        }
      }
    },
    [
      adaptedConn,
      bridge,
      canQueueSend,
      confirmBusy,
      hostDeviceId,
      onToast,
      pinToBottom,
      queuedConfirmations,
      resolvedBotId,
      scope,
      session,
    ],
  )

  const handleConfirmRecommendedAll = useCallback(async (): Promise<void> => {
    if (!canQueueSend || confirmBusy || confirmBatch.explicit.length === 0) return
    const targets = confirmBatch.explicit.filter(
      ({ item }) => !queuedConfirmations.queuedIds.has(item.id),
    )
    if (targets.length === 0) {
      onToast('所选推荐确认均已在排队中')
      return
    }
    const originScopeKey = activeScopeKeyRef.current
    const originConn = adaptedConn
    const originBotId = resolvedBotId ?? getAdaptedBotId(originConn)
    setConfirmBusy(true)
    try {
      const outcomes: (HostAgentSendOutcome | undefined)[] = []
      for (const { item, action } of targets) {
        if (activeScopeKeyRef.current !== originScopeKey) return
        const opts = buildQuickQueueSendOptions(session.queueSupported)
        const replyTo = buildConfirmationReplyContext(item)
        const res = await originConn.hostAgent.send(hostDeviceId, scope, action.prompt, undefined, replyTo, opts)
        session.recordSendReceipt?.({ connection: originConn, scopeKey: originScopeKey, ...(originBotId !== undefined ? { resolvedBotId: originBotId } : {}), text: action.prompt, replyTo, ...(opts !== undefined ? { delivery: opts.delivery, clientMessageId: opts.clientMessageId } : {}), res })
        outcomes.push(res?.outcome)
        if (activeScopeKeyRef.current === originScopeKey && res?.outcome === 'queued' && opts !== undefined) {
          queuedConfirmations.markQueued(item.id, opts.clientMessageId)
        }
      }
      if (activeScopeKeyRef.current !== originScopeKey) return
      bridge.haptic('success')
      const toastMsg = formatQuickSendBatchToast(outcomes)
      if (toastMsg !== null) onToast(toastMsg)
      if (outcomes.some(o => o !== 'queued')) await session.reloadAll()
    } catch (err) {
      if (activeScopeKeyRef.current === originScopeKey) {
        onToast(err instanceof Error ? err.message : '推荐确认发送失败')
      }
    } finally {
      if (activeScopeKeyRef.current === originScopeKey) {
        setConfirmBusy(false)
      }
    }
  }, [
    adaptedConn,
    bridge,
    canQueueSend,
    confirmBatch.explicit,
    confirmBusy,
    hostDeviceId,
    onToast,
    queuedConfirmations,
    resolvedBotId,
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
        queuedIds: queuedConfirmations.queuedIds,
        online: online && adaptedConn !== null,
        isRunning,
        queueSupported: session.queueSupported,
        sending,
        setSending,
        pinToBottom,
        onHaptic: () => bridge.haptic('light'),
        onToast,
        sendConfirm: async (prompt, replyTo) => {
          const originScopeKey = activeScopeKeyRef.current
          const originConn = adaptedConn!
          const originBotId = resolvedBotId ?? getAdaptedBotId(originConn)
          const opts = buildQuickQueueSendOptions(session.queueSupported)
          const res = await originConn.hostAgent.send(hostDeviceId, scope, prompt, undefined, replyTo, opts)
          session.recordSendReceipt?.({ connection: originConn, scopeKey: originScopeKey, ...(originBotId !== undefined ? { resolvedBotId: originBotId } : {}), text: prompt, replyTo, ...(opts !== undefined ? { delivery: opts.delivery, clientMessageId: opts.clientMessageId } : {}), res })
          if (res?.outcome === 'queued') {
            if (opts !== undefined && replyTo.confirmationId !== undefined) {
              queuedConfirmations.markQueued(replyTo.confirmationId, opts.clientMessageId)
            }
            onToast(CHAT_UI.sendQueued)
          }
          return res
        },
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
      queuedConfirmations,
      resolvedBotId,
      scope,
      sending,
      session,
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
    queuedIds: queuedConfirmations.queuedIds,
    markQueued: queuedConfirmations.markQueued,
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
