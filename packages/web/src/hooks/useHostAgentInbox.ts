import {
  STARHIVE_BOT_ID,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentPendingDecision,
  type WorkspaceStatusResponse,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { ApiClient } from '../api/client'
import { classifyApprovalRisk } from '../components/chat/approvalRisk'
import type { InboxChatApprovalPreview } from '../components/sidebar/SidebarAttentionInbox'
import {
  resolveApprovalChatId,
  type InboxJoinRequestItem,
  type TaskQueueItem,
} from '../components/sidebar/taskQueue'
import type { ConnectionEvent } from '../conn/types'
import type { UiConnection } from '../conn/UiConnection'
import { humanError } from '../lib/errors'
import type { AuthState } from '../state/appState'

function chatApprovalKey(deviceId: string, chatId: string): string {
  return `${deviceId}\u0000${chatId}`
}

function toApprovalPreview(decision: HostAgentPendingDecision): InboxChatApprovalPreview {
  return {
    requestId: decision.requestId,
    kind: decision.kind,
    summary: decision.summary,
    ...(decision.tool !== undefined ? { tool: decision.tool } : {}),
    ...(decision.command !== undefined ? { command: decision.command } : {}),
    ...(decision.target !== undefined ? { target: decision.target } : {}),
  }
}

function indexDecisionsForDevice(
  deviceId: string,
  decisions: readonly HostAgentPendingDecision[],
): Record<string, InboxChatApprovalPreview> {
  const next: Record<string, InboxChatApprovalPreview> = {}
  for (const decision of decisions) {
    const targetDeviceId = decision.deviceId ?? deviceId
    if (targetDeviceId !== deviceId) continue
    const key = chatApprovalKey(deviceId, decision.chatId)
    const existing = next[key]
    if (existing === undefined || (existing.kind !== 'approval' && decision.kind === 'approval')) {
      next[key] = toApprovalPreview(decision)
    }
  }
  return next
}

/**
 * 零伪造三层审批归属解析：
 * 1. 远端决策已显式携带 `decision.deviceId` → 直接采用；
 * 2. 宿主本机决策（缺 `deviceId`）且宿主设备 `hostDeviceId` 在线 → 归属宿主；
 * 3. 反查 `chatsByDevice` 中唯一包含 `decision.chatId` 的在线设备；歧义或找不到则返回 `undefined` 不建假索引。
 */
export function resolveDecisionDeviceId(params: {
  decision: Pick<HostAgentPendingDecision, 'deviceId' | 'chatId'>
  hostDeviceId?: string | undefined
  chatsByDevice?: Readonly<Record<string, readonly ChatSummary[]>> | undefined
  onlineDeviceIds: ReadonlySet<string>
}): string | undefined {
  const { decision, hostDeviceId, chatsByDevice, onlineDeviceIds } = params
  if (decision.deviceId !== undefined && decision.deviceId !== '') {
    return decision.deviceId
  }
  if (hostDeviceId !== undefined && hostDeviceId !== '' && onlineDeviceIds.has(hostDeviceId)) {
    return hostDeviceId
  }
  if (chatsByDevice !== undefined) {
    let matchedDeviceId: string | undefined
    for (const [devId, chats] of Object.entries(chatsByDevice)) {
      if (!onlineDeviceIds.has(devId)) continue
      if (chats.some(c => c.archived !== true && c.chatId === decision.chatId)) {
        if (matchedDeviceId !== undefined && matchedDeviceId !== devId) {
          return undefined
        }
        matchedDeviceId = devId
      }
    }
    return matchedDeviceId
  }
  return undefined
}

export interface UseHostAgentInboxOptions {
  api: ApiClient
  auth: AuthState
  connection: UiConnection | null
  connectionOpen: boolean
  devices: readonly DeviceSummary[]
  chatsByDevice?: Record<string, ChatSummary[]>
  /** `bot:starhive` 真实宿主机 ID，用于本机缺失 `deviceId` 决策的零伪造归属与离线清理。 */
  starhiveHostDeviceId?: string
  onRefreshDeviceChats?: (deviceId: string) => void
  onOpenProjectChat?: (projectKey: string, chatId: string) => void
  onToast: (message: string) => void
}

export interface UseHostAgentInboxResult {
  pendingJoinRequests: InboxJoinRequestItem[]
  approvalPreviewsByChat: Record<string, InboxChatApprovalPreview>
  workspaceStatus: WorkspaceStatusResponse | null
  canManageWorkspace: boolean
  isWorkspaceRoot: boolean
  busyIds: ReadonlySet<string>
  quickApproveChat: (item: TaskQueueItem, decision: 'once' | 'reject') => Promise<void>
  approveJoinRequest: (
    requestId: string,
    hostname: string,
  ) => Promise<void>
  rejectJoinRequest: (requestId: string, hostname: string) => Promise<void>
  refreshInbox: () => void
}

/**
 * 全局注意力收件箱数据聚合 Hook：
 * - 实时同步各在线设备的 Chat 阻塞审批预览；
 * - 定期并按事件拉取 Zero-Hub 工作区待审批入域申请（含 6 位 SAS 核验码）；
 * - 提供阻塞审批与入域核验的快捷决策动作（巡检 Plan Task 统一要求点进详情审阅）。
 */
export function useHostAgentInbox(options: UseHostAgentInboxOptions): UseHostAgentInboxResult {
  const {
    api,
    auth,
    connection,
    connectionOpen,
    devices,
    chatsByDevice,
    starhiveHostDeviceId,
    onRefreshDeviceChats,
    onOpenProjectChat,
    onToast,
  } = options

  const [approvalPreviewsByChat, setApprovalPreviewsByChat] = useState<
    Record<string, InboxChatApprovalPreview>
  >({})
  const [workspaceStatus, setWorkspaceStatus] = useState<WorkspaceStatusResponse | null>(null)
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set())

  const fetchedDecisionSigRef = useRef<Map<string, string>>(new Map())
  const botOwnedDevicesRef = useRef<Map<string, Set<string>>>(new Map())
  const inflightBotGetRef = useRef<Promise<readonly HostAgentPendingDecision[] | null> | null>(null)
  const approvalPreviewsRef = useRef(approvalPreviewsByChat)
  approvalPreviewsRef.current = approvalPreviewsByChat
  const chatsByDeviceRef = useRef(chatsByDevice)
  chatsByDeviceRef.current = chatsByDevice
  const onlineDeviceIds = useMemo(
    () => new Set(devices.filter(d => d.status === 'online').map(d => d.deviceId)),
    [devices],
  )
  const onlineDeviceIdsRef = useRef(onlineDeviceIds)
  onlineDeviceIdsRef.current = onlineDeviceIds

  const markBusy = useCallback((id: string, busy: boolean): void => {
    setBusyIds(prev => {
      const next = new Set(prev)
      if (busy) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])

  const applyBoardDecisions = useCallback(
    (deviceId: string, decisions: readonly HostAgentPendingDecision[]): void => {
      const prefix = `${deviceId}\u0000`
      const incoming = indexDecisionsForDevice(deviceId, decisions)
      setApprovalPreviewsByChat(prev => {
        const next: Record<string, InboxChatApprovalPreview> = {}
        let prevCount = 0
        for (const [k, v] of Object.entries(prev)) {
          prevCount += 1
          if (!k.startsWith(prefix)) next[k] = v
        }
        Object.assign(next, incoming)
        const nextEntries = Object.entries(next)
        if (nextEntries.length === prevCount) {
          let same = true
          for (const [k, v] of nextEntries) {
            const old = prev[k]
            if (
              old === undefined ||
              old.requestId !== v.requestId ||
              old.kind !== v.kind ||
              old.summary !== v.summary ||
              old.tool !== v.tool ||
              old.command !== v.command ||
              old.target !== v.target
            ) {
              same = false
              break
            }
          }
          if (same) return prev
        }
        return next
      })
    },
    [],
  )

  const applyBotBoardDecisions = useCallback(
    (
      botId: string,
      hostDeviceId: string | undefined,
      decisions: readonly HostAgentPendingDecision[],
    ): void => {
      const byDevice = new Map<string, HostAgentPendingDecision[]>()
      for (const d of decisions) {
        const targetDev = resolveDecisionDeviceId({
          decision: d,
          hostDeviceId,
          chatsByDevice: chatsByDeviceRef.current,
          onlineDeviceIds: onlineDeviceIdsRef.current,
        })
        if (targetDev === undefined || targetDev === '') continue
        const list = byDevice.get(targetDev)
        if (list !== undefined) list.push(d)
        else byDevice.set(targetDev, [d])
      }
      const prevDevices = botOwnedDevicesRef.current.get(botId)
      const affectedDevices = new Set<string>(byDevice.keys())
      if (hostDeviceId !== undefined && hostDeviceId !== '') affectedDevices.add(hostDeviceId)
      if (prevDevices !== undefined) {
        for (const devId of prevDevices) affectedDevices.add(devId)
      }
      for (const devId of affectedDevices) {
        applyBoardDecisions(devId, byDevice.get(devId) ?? [])
      }
      botOwnedDevicesRef.current.set(botId, new Set(byDevice.keys()))
    },
    [applyBoardDecisions],
  )

  const fetchStarhiveBoardDecisions = useCallback(
    async (hostDeviceId?: string): Promise<readonly HostAgentPendingDecision[] | null> => {
      if (connection === null || !connectionOpen || connection.bot === undefined) return null
      if (
        hostDeviceId !== undefined &&
        hostDeviceId !== '' &&
        !onlineDeviceIdsRef.current.has(hostDeviceId)
      ) {
        applyBotBoardDecisions(STARHIVE_BOT_ID, hostDeviceId, [])
        return null
      }
      if (inflightBotGetRef.current !== null) return inflightBotGetRef.current
      const pending = connection.bot
        .get(STARHIVE_BOT_ID)
        .then(res => {
          const decisions = res.board.pendingDecisions
          applyBotBoardDecisions(STARHIVE_BOT_ID, hostDeviceId, decisions)
          return decisions
        })
        .catch(() => null)
        .finally(() => {
          if (inflightBotGetRef.current === pending) inflightBotGetRef.current = null
        })
      inflightBotGetRef.current = pending
      return pending
    },
    [applyBotBoardDecisions, connection, connectionOpen],
  )

  const fetchBoardDecisionsForDevice = useCallback(
    async (deviceId: string): Promise<Record<string, InboxChatApprovalPreview>> => {
      if (connection === null || !connectionOpen || connection.bot === undefined) return {}
      const decisions = await fetchStarhiveBoardDecisions(starhiveHostDeviceId)
      if (decisions === null) return {}
      const matched = decisions.filter(
        d =>
          resolveDecisionDeviceId({
            decision: d,
            hostDeviceId: starhiveHostDeviceId,
            chatsByDevice: chatsByDeviceRef.current,
            onlineDeviceIds: onlineDeviceIdsRef.current,
          }) === deviceId,
      )
      return indexDecisionsForDevice(deviceId, matched)
    },
    [connection, connectionOpen, fetchStarhiveBoardDecisions, starhiveHostDeviceId],
  )

  useEffect(() => {
    if (connection === null || !connectionOpen || !connection.bot) return
    const starhiveHostOffline =
      starhiveHostDeviceId !== undefined &&
      starhiveHostDeviceId !== '' &&
      !onlineDeviceIds.has(starhiveHostDeviceId)
    if (starhiveHostOffline) {
      fetchedDecisionSigRef.current.clear()
      applyBotBoardDecisions(STARHIVE_BOT_ID, starhiveHostDeviceId, [])
      return
    }
    const activeDevices = new Set<string>()
    let hasChanges = false
    for (const deviceId of onlineDeviceIds) {
      const waitingChats = (chatsByDevice?.[deviceId] ?? []).filter(
        c => c.archived !== true && c.pendingApprovals > 0,
      )
      if (waitingChats.length === 0) {
        if (fetchedDecisionSigRef.current.has(deviceId)) {
          fetchedDecisionSigRef.current.delete(deviceId)
          applyBoardDecisions(deviceId, [])
        }
        continue
      }
      activeDevices.add(deviceId)
      const sig = waitingChats.map(c => `${c.chatId}:${c.pendingApprovals}:${c.lastSeq}`).sort().join(',')
      if (fetchedDecisionSigRef.current.get(deviceId) !== sig) {
        fetchedDecisionSigRef.current.set(deviceId, sig)
        hasChanges = true
      }
    }
    if (hasChanges) {
      void fetchStarhiveBoardDecisions(starhiveHostDeviceId)
    }
    for (const deviceId of fetchedDecisionSigRef.current.keys()) {
      if (!activeDevices.has(deviceId)) {
        fetchedDecisionSigRef.current.delete(deviceId)
        applyBoardDecisions(deviceId, [])
      }
    }
  }, [
    applyBoardDecisions,
    applyBotBoardDecisions,
    chatsByDevice,
    connection,
    connectionOpen,
    fetchStarhiveBoardDecisions,
    onlineDeviceIds,
    starhiveHostDeviceId,
  ])

  const fetchWorkspaceStatus = useCallback(async (): Promise<void> => {
    if (auth !== 'authed') return
    try {
      const next = await api.getWorkspaceStatus()
      setWorkspaceStatus(next)
    } catch {
      // 非 Zero-Hub 或无权限模式静默忽略
    }
  }, [api, auth])

  useEffect(() => {
    if (auth !== 'authed') {
      setWorkspaceStatus(null)
      return
    }
    void fetchWorkspaceStatus()
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void fetchWorkspaceStatus()
      }
    }, 30_000)
    return () => clearInterval(timer)
  }, [auth, fetchWorkspaceStatus])

  useEffect(() => {
    if (connection === null) return
    return connection.subscribe((ev: ConnectionEvent) => {
      if (ev.type === 'state' && ev.state === 'open') {
        fetchedDecisionSigRef.current.clear()
        void fetchWorkspaceStatus()
        return
      }
      if (ev.type === 'device') {
        void fetchWorkspaceStatus()
        return
      }
      if (ev.type === 'bot-event' && ev.event.type === 'state_board') {
        applyBotBoardDecisions(ev.botId, ev.hostDeviceId, ev.event.board.pendingDecisions)
        return
      }
      if (ev.type === 'host-agent-event' && ev.event.type === 'state_board') {
        applyBoardDecisions(ev.deviceId, ev.event.board.pendingDecisions)
        return
      }
    })
  }, [applyBoardDecisions, applyBotBoardDecisions, connection, fetchWorkspaceStatus])

  const pendingJoinRequests = useMemo<InboxJoinRequestItem[]>(() => {
    const reqs = workspaceStatus?.pendingRequests ?? []
    return reqs.map(req => {
      const parsed = Date.parse(req.createdAt)
      return {
        requestId: req.requestId,
        deviceId: req.deviceId,
        hostname: req.hostname,
        os: req.os,
        arch: req.arch,
        ...(req.deviceKind !== undefined ? { deviceKind: req.deviceKind } : {}),
        sasCode: req.sasCode,
        createdAt: Number.isFinite(parsed) ? parsed : 0,
      }
    })
  }, [workspaceStatus])

  const approveJoinRequest = useCallback(
    async (requestId: string, hostname: string): Promise<void> => {
      const busyKey = `join:${requestId}`
      markBusy(busyKey, true)
      try {
        await api.approveWorkspaceJoin(requestId, { role: 'member', label: hostname })
        onToast(`已批准 ${hostname} 加入工作区（Member）`)
        await fetchWorkspaceStatus()
      } catch (err) {
        onToast(`批准入域失败：${humanError(err)}`)
      } finally {
        markBusy(busyKey, false)
      }
    },
    [api, fetchWorkspaceStatus, markBusy, onToast],
  )

  const rejectJoinRequest = useCallback(
    async (requestId: string, hostname: string): Promise<void> => {
      const busyKey = `join:${requestId}`
      markBusy(busyKey, true)
      try {
        await api.rejectWorkspaceJoin(requestId, 'rejected_in_inbox')
        onToast(`已拒绝 ${hostname} 的入域申请`)
        await fetchWorkspaceStatus()
      } catch (err) {
        onToast(`拒绝入域失败：${humanError(err)}`)
      } finally {
        markBusy(busyKey, false)
      }
    },
    [api, fetchWorkspaceStatus, markBusy, onToast],
  )

  const quickApproveChat = useCallback(
    async (item: TaskQueueItem, decision: 'once' | 'reject'): Promise<void> => {
      if (connection === null) return
      const deviceId = item.device.deviceId
      const chatId = resolveApprovalChatId(item) ?? item.chat.chatId
      const key = chatApprovalKey(deviceId, chatId)
      const busyKey = `chat:${chatId}`
      markBusy(busyKey, true)
      try {
        let preview = approvalPreviewsRef.current[key]
        if (preview === undefined && (connection.bot !== undefined || connection.hostAgent !== undefined)) {
          const fresh = await fetchBoardDecisionsForDevice(deviceId)
          preview = fresh[key]
        }
        if (preview === undefined || preview.kind !== 'approval') {
          onRefreshDeviceChats?.(deviceId)
          onOpenProjectChat?.(item.projectKey, chatId)
          onToast('请在该会话中查看并回复待处理请求')
          return
        }
        if (
          decision === 'once' &&
          classifyApprovalRisk({
            kind: preview.kind,
            command: preview.command,
            target: preview.target,
            summary: preview.summary,
          }) === 'high'
        ) {
          onOpenProjectChat?.(item.projectKey, chatId)
          onToast('高风险操作请在对话内确认')
          return
        }
        await connection.approveChat(deviceId, chatId, preview.requestId, decision)
        setApprovalPreviewsByChat(prev => {
          if (!(key in prev)) return prev
          const next = { ...prev }
          delete next[key]
          return next
        })
        fetchedDecisionSigRef.current.delete(deviceId)
        onRefreshDeviceChats?.(deviceId)
        onToast(decision === 'once' ? '已允许本次操作' : '已拒绝该操作')
      } catch (err) {
        onToast(`审批操作失败：${humanError(err)}`)
      } finally {
        markBusy(busyKey, false)
      }
    },
    [connection, fetchBoardDecisionsForDevice, markBusy, onOpenProjectChat, onRefreshDeviceChats, onToast],
  )

  const refreshInbox = useCallback((): void => {
    fetchedDecisionSigRef.current.clear()
    void fetchWorkspaceStatus()
  }, [fetchWorkspaceStatus])

  return {
    pendingJoinRequests,
    approvalPreviewsByChat,
    workspaceStatus,
    canManageWorkspace: workspaceStatus?.canWrite === true,
    isWorkspaceRoot: workspaceStatus?.isRoot === true,
    busyIds,
    quickApproveChat,
    approveJoinRequest,
    rejectJoinRequest,
    refreshInbox,
  }
}
