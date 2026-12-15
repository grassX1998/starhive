import type {
  ChatSummary,
  DeviceSummary,
  HostAgentPendingDecision,
  HostAgentScope,
  HostAgentSummary,
  HostProposal,
  WorkspaceStatusResponse,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import type { ApiClient } from '../api/client'
import { useProposalApproveFlow } from '../components/hostAgent/InplaceLockConflictDialog'
import type { InboxChatApprovalPreview } from '../components/sidebar/SidebarAttentionInbox'
import type { ConnectionEvent } from '../conn/types'
import type { UiConnection } from '../conn/UiConnection'
import { humanError } from '../lib/errors'
import type { AuthState } from '../state/appState'
import { projectKey } from '../state/projects'
import type {
  InboxJoinRequestItem,
  InboxProposalItem,
  TaskQueueItem,
} from '../components/sidebar/taskQueue'

function normalizePath(p: string): string {
  return p.replace(/[\\/]+$/, '')
}

function scopeBucketKey(deviceId: string, hostId: string): string {
  return `${deviceId}\u0000${hostId}`
}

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

export interface UseHostAgentInboxOptions {
  api: ApiClient
  auth: AuthState
  connection: UiConnection | null
  connectionOpen: boolean
  devices: readonly DeviceSummary[]
  hostAgentsByDevice: Record<string, HostAgentSummary[]>
  chatsByDevice?: Record<string, ChatSummary[]>
  onRefreshDeviceChats?: (deviceId: string) => void
  onOpenProjectChat?: (projectKey: string, chatId: string) => void
  onToast: (message: string) => void
}

export interface UseHostAgentInboxResult {
  pendingProposals: InboxProposalItem[]
  pendingJoinRequests: InboxJoinRequestItem[]
  approvalPreviewsByChat: Record<string, InboxChatApprovalPreview>
  canManageWorkspace: boolean
  isWorkspaceRoot: boolean
  busyIds: ReadonlySet<string>
  approveProposal: (item: InboxProposalItem) => Promise<void>
  rejectProposal: (item: InboxProposalItem) => Promise<void>
  quickApproveChat: (item: TaskQueueItem, decision: 'once' | 'reject') => Promise<void>
  approveJoinRequest: (
    requestId: string,
    role: 'trusted' | 'untrusted',
    hostname: string,
  ) => Promise<void>
  rejectJoinRequest: (requestId: string, hostname: string) => Promise<void>
  refreshInbox: () => void
  conflictDialog: ReactNode
}

/**
 * 全局注意力收件箱数据聚合 Hook：
 * - 自动拉取并实时同步各在线设备/项目的 pending HostProposal；
 * - 定期并按事件拉取 Zero-Hub 工作区待审批入域申请（含 6 位 SAS 核验码）；
 * - 提供原地批准/拒绝快捷决策动作，避免用户必须钻进 Host Agent 或设置子页才能处理。
 */
export function useHostAgentInbox(options: UseHostAgentInboxOptions): UseHostAgentInboxResult {
  const {
    api,
    auth,
    connection,
    connectionOpen,
    devices,
    hostAgentsByDevice,
    chatsByDevice,
    onRefreshDeviceChats,
    onOpenProjectChat,
    onToast,
  } = options

  const [proposalsByKey, setProposalsByKey] = useState<Record<string, HostProposal[]>>({})
  const [approvalPreviewsByChat, setApprovalPreviewsByChat] = useState<
    Record<string, InboxChatApprovalPreview>
  >({})
  const [workspaceStatus, setWorkspaceStatus] = useState<WorkspaceStatusResponse | null>(null)
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set())

  const fetchedCountRef = useRef<Map<string, number>>(new Map())
  const fetchedDecisionSigRef = useRef<Map<string, string>>(new Map())
  const approvalPreviewsRef = useRef(approvalPreviewsByChat)
  approvalPreviewsRef.current = approvalPreviewsByChat
  const devicesRef = useRef(devices)
  devicesRef.current = devices
  const hostAgentsRef = useRef(hostAgentsByDevice)
  hostAgentsRef.current = hostAgentsByDevice

  const markBusy = useCallback((id: string, busy: boolean): void => {
    setBusyIds(prev => {
      const next = new Set(prev)
      if (busy) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])

  const fetchProposalsForScope = useCallback(
    async (deviceId: string, hostId: string, scope: HostAgentScope): Promise<void> => {
      if (connection === null || !connectionOpen || !connection.hostAgent) return
      const key = scopeBucketKey(deviceId, hostId)
      try {
        const res = await connection.hostAgent.listProposals(deviceId, scope, 'pending')
        const pending = res.proposals.filter(
          p =>
            p.status === 'pending' &&
            !p.fingerprint.startsWith('review:') &&
            !p.fingerprint.startsWith('session-review:'),
        )
        setProposalsByKey(prev => {
          const existing = prev[key]
          if (pending.length === 0 && (existing === undefined || existing.length === 0)) {
            return prev
          }
          if (pending.length === 0) {
            const next = { ...prev }
            delete next[key]
            return next
          }
          return { ...prev, [key]: pending }
        })
      } catch {
        // 旧版本节点或离线设备静默容错
      }
    },
    [connection, connectionOpen],
  )

  // 根据各设备 HostAgentSummary 的 pendingProposalsCount 增量拉取待审提案
  useEffect(() => {
    if (connection === null || !connectionOpen || !connection.hostAgent) return
    const onlineSet = new Set(devices.filter(d => d.status === 'online').map(d => d.deviceId))
    const activeKeys = new Set<string>()

    for (const [deviceId, agents] of Object.entries(hostAgentsByDevice)) {
      if (!onlineSet.has(deviceId)) continue
      for (const summary of agents) {
        const key = scopeBucketKey(deviceId, summary.hostId)
        activeKeys.add(key)
        const prevCount = fetchedCountRef.current.get(key)
        if (summary.pendingProposalsCount > 0) {
          if (prevCount !== summary.pendingProposalsCount) {
            fetchedCountRef.current.set(key, summary.pendingProposalsCount)
            void fetchProposalsForScope(deviceId, summary.hostId, summary.scope)
          }
        } else if (prevCount !== 0) {
          fetchedCountRef.current.set(key, 0)
          setProposalsByKey(prev => {
            if (!(key in prev)) return prev
            const next = { ...prev }
            delete next[key]
            return next
          })
        }
      }
    }

    // 清理已下线/移除设备的提案缓存
    for (const key of fetchedCountRef.current.keys()) {
      if (!activeKeys.has(key)) fetchedCountRef.current.delete(key)
    }
    setProposalsByKey(prev => {
      let changed = false
      const next: Record<string, HostProposal[]> = {}
      for (const [key, list] of Object.entries(prev)) {
        if (activeKeys.has(key)) next[key] = list
        else changed = true
      }
      return changed ? next : prev
    })
  }, [connection, connectionOpen, devices, fetchProposalsForScope, hostAgentsByDevice])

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

  const fetchBoardDecisionsForDevice = useCallback(
    async (deviceId: string): Promise<Record<string, InboxChatApprovalPreview>> => {
      if (connection === null || !connectionOpen || !connection.hostAgent) return {}
      try {
        const res = await connection.hostAgent.get(deviceId, { kind: 'device' })
        const indexed = indexDecisionsForDevice(deviceId, res.board.pendingDecisions)
        applyBoardDecisions(deviceId, res.board.pendingDecisions)
        return indexed
      } catch {
        return {}
      }
    },
    [applyBoardDecisions, connection, connectionOpen],
  )

  useEffect(() => {
    if (connection === null || !connectionOpen || !connection.hostAgent) return
    const onlineSet = new Set(devices.filter(d => d.status === 'online').map(d => d.deviceId))
    const activeDevices = new Set<string>()
    for (const deviceId of onlineSet) {
      const waitingChats = (chatsByDevice?.[deviceId] ?? []).filter(
        c => c.archived !== true && c.pendingApprovals > 0,
      )
      const hostDecisions = (hostAgentsByDevice[deviceId] ?? []).reduce(
        (sum, s) => sum + s.pendingDecisionsCount,
        0,
      )
      if (waitingChats.length === 0 && hostDecisions === 0) {
        if (fetchedDecisionSigRef.current.has(deviceId)) {
          fetchedDecisionSigRef.current.delete(deviceId)
          applyBoardDecisions(deviceId, [])
        }
        continue
      }
      activeDevices.add(deviceId)
      const sig = `${waitingChats.map(c => `${c.chatId}:${c.pendingApprovals}:${c.lastSeq}`).sort().join(',')}|${hostDecisions}`
      if (fetchedDecisionSigRef.current.get(deviceId) !== sig) {
        fetchedDecisionSigRef.current.set(deviceId, sig)
        void fetchBoardDecisionsForDevice(deviceId)
      }
    }
    for (const deviceId of fetchedDecisionSigRef.current.keys()) {
      if (!activeDevices.has(deviceId)) {
        fetchedDecisionSigRef.current.delete(deviceId)
        applyBoardDecisions(deviceId, [])
      }
    }
  }, [
    applyBoardDecisions,
    chatsByDevice,
    connection,
    connectionOpen,
    devices,
    fetchBoardDecisionsForDevice,
    hostAgentsByDevice,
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

  // 实时监听 host-agent-event 同步 proposals_changed，以及重连/设备变化时刷新工作区审批
  useEffect(() => {
    if (connection === null) return
    return connection.subscribe((ev: ConnectionEvent) => {
      if (ev.type === 'state' && ev.state === 'open') {
        fetchedCountRef.current.clear()
        fetchedDecisionSigRef.current.clear()
        void fetchWorkspaceStatus()
        return
      }
      if (ev.type === 'device') {
        void fetchWorkspaceStatus()
        return
      }
      if (ev.type === 'host-agent-event' && ev.event.type === 'state_board') {
        applyBoardDecisions(ev.deviceId, ev.event.board.pendingDecisions)
        return
      }
      if (ev.type === 'host-agent-event' && ev.event.type === 'proposals_changed') {
        const key = scopeBucketKey(ev.deviceId, ev.hostId)
        const pending = ev.event.proposals.filter(
          p =>
            p.status === 'pending' &&
            !p.fingerprint.startsWith('review:') &&
            !p.fingerprint.startsWith('session-review:'),
        )
        fetchedCountRef.current.set(key, pending.length)
        setProposalsByKey(prev => {
          if (pending.length === 0) {
            if (!(key in prev)) return prev
            const next = { ...prev }
            delete next[key]
            return next
          }
          return { ...prev, [key]: pending }
        })
      }
    })
  }, [applyBoardDecisions, connection, fetchWorkspaceStatus])

  const pendingProposals = useMemo<InboxProposalItem[]>(() => {
    const deviceById = new Map(devices.map(d => [d.deviceId, d]))
    const seen = new Set<string>()
    const result: InboxProposalItem[] = []
    for (const [key, list] of Object.entries(proposalsByKey)) {
      const sep = key.indexOf('\u0000')
      const deviceId = sep >= 0 ? key.slice(0, sep) : key
      const hostId = sep >= 0 ? key.slice(sep + 1) : 'device'
      const device = deviceById.get(deviceId)
      if (device === undefined || device.status !== 'online') continue
      for (const proposal of list) {
        if (proposal.status !== 'pending' || seen.has(proposal.id)) continue
        seen.add(proposal.id)
        const projectPath =
          proposal.scope.kind === 'project' ? normalizePath(proposal.scope.projectPath) : undefined
        result.push({
          id: proposal.id,
          deviceId,
          hostname: device.hostname,
          hostId,
          scope: proposal.scope,
          ...(projectPath !== undefined
            ? { projectPath, projectKey: projectKey(deviceId, projectPath) }
            : {}),
          proposal,
        })
      }
    }
    return result
  }, [devices, proposalsByKey])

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

  const removeProposalLocally = useCallback((deviceId: string, hostId: string, proposalId: string) => {
    const key = scopeBucketKey(deviceId, hostId)
    setProposalsByKey(prev => {
      const list = prev[key]
      if (list === undefined) return prev
      const nextList = list.filter(p => p.id !== proposalId)
      if (nextList.length === 0) {
        const next = { ...prev }
        delete next[key]
        return next
      }
      return { ...prev, [key]: nextList }
    })
  }, [])

  const defaultScope = useMemo<HostAgentScope>(() => ({ kind: 'device' }), [])
  const proposalList = useMemo(() => pendingProposals.map(item => item.proposal), [pendingProposals])
  const emptyTasks = useMemo(() => [], [])

  const handleOpenConflictHolder = useCallback(
    (chatId: string, projectPath: string, targetDeviceId?: string): void => {
      if (onOpenProjectChat === undefined || targetDeviceId === undefined) return
      onOpenProjectChat(projectKey(targetDeviceId, normalizePath(projectPath)), chatId)
    },
    [onOpenProjectChat],
  )

  const noopReload = useCallback(async (): Promise<void> => undefined, [])

  const { handleApproveProposal, conflictDialog } = useProposalApproveFlow({
    connection,
    deviceId: '',
    scope: defaultScope,
    proposals: proposalList,
    activeTasks: emptyTasks,
    reloadAll: noopReload,
    onToast,
    ...(onOpenProjectChat !== undefined ? { onOpenTask: handleOpenConflictHolder } : {}),
    onProposalApproved: ({ deviceId, hostId, proposalId }) => {
      if (hostId !== undefined) {
        removeProposalLocally(deviceId, hostId, proposalId)
        return
      }
      setProposalsByKey(prev => {
        let changed = false
        const next: Record<string, HostProposal[]> = {}
        for (const [key, list] of Object.entries(prev)) {
          const filtered = list.filter(p => p.id !== proposalId)
          if (filtered.length !== list.length) changed = true
          if (filtered.length > 0) next[key] = filtered
        }
        return changed ? next : prev
      })
    },
  })

  const approveProposal = useCallback(
    async (item: InboxProposalItem): Promise<void> => {
      if (connection?.hostAgent === undefined) return
      const busyKey = `proposal:${item.id}`
      await handleApproveProposal(item.id, {}, {
        deviceId: item.deviceId,
        hostId: item.hostId,
        scope: item.scope,
        proposalTitle: item.proposal.title,
        ...(item.projectPath !== undefined ? { projectPath: item.projectPath } : {}),
        onBusyChange: busy => markBusy(busyKey, busy),
        onErrorToast: err => onToast(`批准提案失败：${humanError(err)}`),
      })
    },
    [connection, handleApproveProposal, markBusy, onToast],
  )

  const rejectProposal = useCallback(
    async (item: InboxProposalItem): Promise<void> => {
      if (connection?.hostAgent === undefined) return
      const busyKey = `proposal:${item.id}`
      markBusy(busyKey, true)
      try {
        await connection.hostAgent.rejectProposal(item.deviceId, {
          scope: item.scope,
          proposalId: item.id,
          dismissPermanently: true,
        })
        removeProposalLocally(item.deviceId, item.hostId, item.id)
        onToast(`已忽略提案：${item.proposal.title}`)
      } catch (err) {
        onToast(`忽略提案失败：${humanError(err)}`)
      } finally {
        markBusy(busyKey, false)
      }
    },
    [connection, markBusy, onToast, removeProposalLocally],
  )

  const approveJoinRequest = useCallback(
    async (requestId: string, role: 'trusted' | 'untrusted', hostname: string): Promise<void> => {
      const busyKey = `join:${requestId}`
      markBusy(busyKey, true)
      try {
        await api.approveWorkspaceJoin(requestId, { role, label: hostname })
        onToast(
          role === 'trusted'
            ? `已批准 ${hostname} 成为 Trusted 管理员`
            : `已批准 ${hostname} 加入工作区`,
        )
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
      const chatId = item.chat.chatId
      const key = chatApprovalKey(deviceId, chatId)
      const busyKey = `chat:${chatId}`
      markBusy(busyKey, true)
      try {
        let preview = approvalPreviewsRef.current[key]
        if (preview === undefined && connection.hostAgent !== undefined) {
          const fresh = await fetchBoardDecisionsForDevice(deviceId)
          preview = fresh[key]
        }
        if (preview === undefined || preview.kind !== 'approval') {
          onOpenProjectChat?.(item.projectKey, chatId)
          onToast('请在该会话中查看并回复待处理请求')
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
    fetchedCountRef.current.clear()
    for (const [deviceId, agents] of Object.entries(hostAgentsRef.current)) {
      const device = devicesRef.current.find(d => d.deviceId === deviceId)
      if (device === undefined || device.status !== 'online') continue
      for (const summary of agents) {
        if (summary.pendingProposalsCount > 0) {
          void fetchProposalsForScope(deviceId, summary.hostId, summary.scope)
        }
      }
    }
    void fetchWorkspaceStatus()
  }, [fetchProposalsForScope, fetchWorkspaceStatus])

  return {
    pendingProposals,
    pendingJoinRequests,
    approvalPreviewsByChat,
    canManageWorkspace: workspaceStatus?.canWrite === true,
    isWorkspaceRoot: workspaceStatus?.isRoot === true,
    busyIds,
    approveProposal,
    rejectProposal,
    quickApproveChat,
    approveJoinRequest,
    rejectJoinRequest,
    refreshInbox,
    conflictDialog,
  }
}
