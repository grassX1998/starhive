import type { ChatSummary, HostAgentSendOutcome, HostAgentTaskConfirmation } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useState } from 'react'

import { classifyApprovalRisk, type ApprovalRiskInput } from '../components/chat/approvalRisk'
import {
  buildConfirmationReplyContext,
  classifyConfirmationQuickAction,
} from '../components/hostAgent/HostAgentConfirmationActions'
import {
  createQueueSendOptions,
  formatQuickSendBatchToast,
} from '../components/hostAgent/hostAgentQuickSend'
import type { InboxHostAttentionItem, UnifiedAttentionItem } from '../components/sidebar/taskQueue'
import type { UiConnection } from '../conn/UiConnection'
import type { ClientBridge } from '../lib/clientBridge'
import { parseProjectKey } from '../state/projects'
import type { HostAttentionExplicitItem } from './mobileShellHelpers'

/**
 * 为移动端「待办」与「助手」按需拉取 `host_attention` 对应的 `pendingTaskConfirmations`，
 * 并提供二次 Fail-Closed 校验后的批量推荐确认直发回调。
 */
export function useMobileHostConfirmations(params: {
  connection: UiConnection | null
  connectionPhase: string
  unifiedAttention: readonly UnifiedAttentionItem[] | undefined
  initialConfirmations?: Readonly<Record<string, readonly HostAgentTaskConfirmation[]>>
  bridge: ClientBridge
  onToast: (message: string) => void
}) {
  const { connection, connectionPhase, unifiedAttention, initialConfirmations, bridge, onToast } =
    params
  const [confirmationsByAttentionId, setConfirmationsByAttentionId] = useState<
    Record<string, readonly HostAgentTaskConfirmation[]>
  >(() => ({ ...(initialConfirmations ?? {}) }))

  const hostAttentionItems = useMemo(
    () =>
      (unifiedAttention ?? [])
        .filter(
          (e): e is Extract<UnifiedAttentionItem, { kind: 'host_attention' }> =>
            e.kind === 'host_attention',
        )
        .map(e => e.attention),
    [unifiedAttention],
  )
  const hostAttentionKey = useMemo(
    () =>
      hostAttentionItems
        .map(a => `${a.id}:${a.pendingDecisionsCount}:${a.unconfirmedTasksCount}`)
        .join('|'),
    [hostAttentionItems],
  )

  useEffect(() => {
    if (unifiedAttention === undefined) return
    if (hostAttentionItems.length === 0) {
      setConfirmationsByAttentionId(prev => (Object.keys(prev).length === 0 ? prev : {}))
      return
    }
    const activeIds = new Set(hostAttentionItems.map(a => a.id))
    setConfirmationsByAttentionId(prev => {
      let changed = false
      const pruned: Record<string, readonly HostAgentTaskConfirmation[]> = {}
      for (const [id, list] of Object.entries(prev)) {
        if (activeIds.has(id)) pruned[id] = list
        else changed = true
      }
      return changed ? pruned : prev
    })
    if (connection === null || connectionPhase !== 'open') return
    let cancelled = false
    void Promise.all(
      hostAttentionItems.map(async attention => {
        try {
          if (attention.sourceKind === 'bot' && connection.bot !== undefined) {
            const res = await connection.bot.get(attention.targetId)
            return [attention.id, res.board.pendingTaskConfirmations ?? []] as const
          }
          if (attention.sourceKind === 'host' && connection.hostAgent !== undefined) {
            const parsed = attention.projectKey ? parseProjectKey(attention.projectKey) : undefined
            const scope =
              parsed !== undefined
                ? ({ kind: 'project', projectPath: parsed.path } as const)
                : ({ kind: 'device' } as const)
            const res = await connection.hostAgent.get(attention.targetId, scope)
            return [attention.id, res.board.pendingTaskConfirmations ?? []] as const
          }
        } catch {
          // 离线或旧端降级：保持未加载态，Fail-Closed 不暴露直发按钮
        }
        return null
      }),
    ).then(results => {
      if (cancelled) return
      const next: Record<string, readonly HostAgentTaskConfirmation[]> = {}
      for (const pair of results) {
        if (pair !== null && activeIds.has(pair[0])) next[pair[0]] = pair[1]
      }
      setConfirmationsByAttentionId(prev => {
        const merged: Record<string, readonly HostAgentTaskConfirmation[]> = {}
        for (const [id, list] of Object.entries(prev)) {
          if (activeIds.has(id)) merged[id] = list
        }
        Object.assign(merged, next)
        return merged
      })
    })
    return () => {
      cancelled = true
    }
  }, [connection, connectionPhase, hostAttentionItems, hostAttentionKey, unifiedAttention])

  const handleConfirmHostRecommended = useCallback(
    async (
      attention: InboxHostAttentionItem,
      items: readonly HostAttentionExplicitItem[],
    ): Promise<void> => {
      if (connection === null) {
        onToast('连接尚未就绪，请稍候重试')
        throw new Error('connection unavailable')
      }
      // 二次 Fail-Closed 校验，确保绝不绕过 classifyConfirmationQuickAction
      const safeItems = items.filter(
        ({ item }) => classifyConfirmationQuickAction(item).kind === 'explicit',
      )
      if (safeItems.length === 0) return

      try {
        const outcomes: (HostAgentSendOutcome | undefined)[] = []
        for (const { item, action } of safeItems) {
          const replyTo = buildConfirmationReplyContext(item)
          const opts = createQueueSendOptions()
          if (attention.sourceKind === 'bot') {
            const res = await connection.bot.send(
              attention.targetId,
              action.prompt,
              undefined,
              replyTo,
              opts,
            )
            outcomes.push(res?.outcome)
          } else {
            const parsed = attention.projectKey ? parseProjectKey(attention.projectKey) : undefined
            const scope =
              parsed !== undefined
                ? ({ kind: 'project', projectPath: parsed.path } as const)
                : ({ kind: 'device' } as const)
            const res = await connection.hostAgent.send(
              attention.targetId,
              scope,
              action.prompt,
              undefined,
              replyTo,
              opts,
            )
            outcomes.push(res?.outcome)
          }
        }
        bridge.haptic('success')
        const toastMsg = formatQuickSendBatchToast(outcomes)
        if (toastMsg !== null) onToast(toastMsg)
      } catch (error) {
        onToast(error instanceof Error ? error.message : '推荐确认发送失败')
        throw error
      }
    },
    [bridge, connection, onToast],
  )

  return { confirmationsByAttentionId, handleConfirmHostRecommended }
}

/** 移动端待办/任务卡片原地快捷审批（放行本次或拒绝）。 */
export async function quickApproveMobileChat(params: {
  connection: UiConnection | null
  deviceId: string
  chat: ChatSummary
  decision: 'once' | 'reject'
  bridge: ClientBridge
  onOpenChat: () => void
  onRefreshChats: (deviceId: string) => void
  onToast: (message: string) => void
}): Promise<void> {
  const { connection, deviceId, chat, decision, bridge, onOpenChat, onRefreshChats, onToast } = params
  if (connection === null) return
  const pendingState: { current: (ApprovalRiskInput & { requestId: string }) | null } = {
    current: null,
  }
  const unsub = connection.subscribe(event => {
    if (
      event.type !== 'chat-event' ||
      event.deviceId !== deviceId ||
      event.chatId !== chat.chatId
    )
      return
    const payload = event.event
    if (payload.type === 'snapshot' && pendingState.current === null) {
      const first = payload.pending[0]
      if (first !== undefined) {
        pendingState.current = {
          requestId: first.requestId,
          kind: first.kind,
          command: first.command,
          target: first.target,
          summary: first.summary,
        }
      }
    } else if (payload.type === 'approval_req' && pendingState.current === null) {
      pendingState.current = {
        requestId: payload.requestId,
        kind: payload.kind,
        command: payload.command,
        target: payload.target,
        summary: payload.summary,
      }
    } else if (
      payload.type === 'approval_res' &&
      payload.requestId === pendingState.current?.requestId
    ) {
      pendingState.current = null
    }
  })
  try {
    await connection.subscribeChat(deviceId, chat.chatId, 0)
    if (pendingState.current === null) {
      await new Promise(resolve => setTimeout(resolve, 180))
    }
    const req = pendingState.current
    if (req === null) {
      onOpenChat()
      onToast('该待处理项需在对话内查看上下文后确认')
      return
    }
    if (decision === 'once' && classifyApprovalRisk(req) === 'high') {
      onOpenChat()
      onToast('高风险操作请在对话内确认')
      return
    }
    await connection.approveChat(deviceId, chat.chatId, req.requestId, decision)
    bridge.haptic(decision === 'once' ? 'success' : 'warning')
    onToast(decision === 'once' ? '已放行本次审批' : '已拒绝该审批')
    onRefreshChats(deviceId)
  } catch (error) {
    onToast(error instanceof Error ? error.message : '快捷审批失败')
    throw error
  } finally {
    unsub()
    void connection.unsubscribeChat(deviceId, chat.chatId).catch(() => undefined)
  }
}
