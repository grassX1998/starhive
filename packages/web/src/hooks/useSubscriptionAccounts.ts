import {
  isAccountSharedWithDevice,
  isSubscriptionAccountEngine,
  normalizeQuotaSnapshotAt,
  type AccountClusterStatus,
  type AccountRuntimeSnapshot,
  type ChatEngine,
  type DeviceSummary,
  type LocalAdoptableAccount,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useState } from 'react'

import type { AgentConfigApi } from '../components/agent/agentApi'
import type { UiConnection } from '../conn/UiConnection'
import type { AppState } from '../state/appState'

export interface SubscriptionAccountsState {
  rev: number
  accounts: AccountClusterStatus[]
  adoptable: LocalAdoptableAccount[]
  loading: boolean
  refresh: () => Promise<void>
}

/**
 * 将 `GET /api/accounts` 初始列表与 `/ws/ui` 实时推送的 `devices[].accounts` 合并，
 * 在前端即时反映最新 Quota、健康状态与全集群活跃会话数（并按当前时间无感归零过期窗口）。
 */
export function mergeAccountsWithLiveDevices(
  accounts: readonly AccountClusterStatus[],
  devices: readonly DeviceSummary[],
  nowMs = Date.now(),
): AccountClusterStatus[] {
  if (accounts.length === 0) return []
  const deviceById = new Map(devices.map(d => [d.deviceId, d]))
  const liveActiveByAccount = new Map<string, number>()
  let hasAnyLiveDeviceAccounts = false

  for (const device of devices) {
    if (device.status !== 'online') continue
    if (device.accounts !== undefined) hasAnyLiveDeviceAccounts = true
    for (const snap of device.accounts ?? []) {
      liveActiveByAccount.set(
        snap.accountId,
        (liveActiveByAccount.get(snap.accountId) ?? 0) + snap.activeSessions,
      )
    }
  }

  return accounts.map(item => {
    const hostDevice = deviceById.get(item.account.hostDeviceId)
    const hostOnline = hostDevice !== undefined ? hostDevice.status === 'online' : item.hostOnline
    const liveSnap: AccountRuntimeSnapshot | undefined = hostDevice?.accounts?.find(
      snap => snap.accountId === item.account.id,
    )
    const useLiveSnap = liveSnap !== undefined && liveSnap.updatedAtMs >= item.updatedAtMs
    const rawQuota = useLiveSnap ? (liveSnap.quota ?? item.quota) : item.quota
    const quota = rawQuota !== undefined ? normalizeQuotaSnapshotAt(rawQuota, nowMs) : undefined
    const authState = useLiveSnap ? liveSnap.authState : item.authState
    const authError = useLiveSnap ? liveSnap.authError : item.authError
    const activeSessions = hasAnyLiveDeviceAccounts
      ? (liveActiveByAccount.get(item.account.id) ?? 0)
      : item.activeSessions
    const updatedAtMs = useLiveSnap ? liveSnap.updatedAtMs : item.updatedAtMs
    const accountEmail =
      item.account.accountEmail ?? (useLiveSnap ? liveSnap.accountEmail : undefined)

    return {
      account:
        accountEmail !== undefined && accountEmail !== item.account.accountEmail
          ? { ...item.account, accountEmail }
          : item.account,
      hostHostname: hostDevice?.hostname ?? item.hostHostname,
      hostOnline,
      authState,
      ...(authError !== undefined ? { authError } : {}),
      ...(quota !== undefined ? { quota } : {}),
      activeSessions,
      updatedAtMs,
    }
  })
}

/**
 * 筛选某节点上某引擎当前可用的订阅账号（已启用、共享范围覆盖目标节点，且未明确过期/缺失）。
 * 供桌面端 ComposerBar/TaskDraftView 与移动端 MobileChatComposer/MobileNewChatSheet 共用。
 */
export function selectableAccountsForDeviceEngine(
  accounts: readonly AccountClusterStatus[],
  deviceId: string,
  engine: ChatEngine,
): AccountClusterStatus[] {
  if (!isSubscriptionAccountEngine(engine)) return []
  return accounts.filter(
    item =>
      item.account.engine === engine &&
      item.account.enabled &&
      isAccountSharedWithDevice(item.account, deviceId) &&
      item.authState !== 'expired' &&
      item.authState !== 'missing',
  )
}

/** 格式化 Quota 重置倒计时（如 `2h 15m 后重置` / `即将重置`）。 */
export function formatQuotaResetCountdown(
  resetsAtMs: number | undefined,
  nowMs = Date.now(),
): string | undefined {
  if (resetsAtMs === undefined) return undefined
  const diffMs = resetsAtMs - nowMs
  if (diffMs <= 60_000) return '即将重置'
  const totalMinutes = Math.ceil(diffMs / 60_000)
  const days = Math.floor(totalMinutes / (60 * 24))
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return hours > 0 ? `${days}d ${hours}h 后重置` : `${days}d 后重置`
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m 后重置` : `${hours}h 后重置`
  return `${minutes}m 后重置`
}

/**
 * 订阅集群订阅账号池状态：
 * - 鉴权后拉取 `GET /api/accounts`；
 * - 监听 `/ws/ui` 的 `agent-config-changed` 自动刷新；
 * - 与 `devices[].accounts` 实时快照融合。
 */
export function useSubscriptionAccounts(
  api: Pick<AgentConfigApi, 'listAccounts'> | undefined,
  auth: AppState['auth'],
  connection: UiConnection | null,
  devices: readonly DeviceSummary[],
): SubscriptionAccountsState {
  const [rev, setRev] = useState(0)
  const [rawAccounts, setRawAccounts] = useState<AccountClusterStatus[]>([])
  const [adoptable, setAdoptable] = useState<LocalAdoptableAccount[]>([])
  const [loading, setLoading] = useState(false)

  const refresh = useCallback(async (): Promise<void> => {
    if (api?.listAccounts === undefined) return
    setLoading(true)
    try {
      const res = await api.listAccounts()
      setRev(res.rev)
      setRawAccounts(res.accounts)
      setAdoptable(res.adoptable)
    } catch {
      // 老节点或不具备 Zero-Hub AgentConfig 时静默降级为空列表
    } finally {
      setLoading(false)
    }
  }, [api])

  useEffect(() => {
    if (auth !== 'authed') {
      setRev(0)
      setRawAccounts([])
      setAdoptable([])
      return
    }
    void refresh()
  }, [auth, refresh])

  useEffect(() => {
    if (connection === null) return
    return connection.subscribe(event => {
      if (event.type === 'agent-config-changed') {
        void refresh()
      }
    })
  }, [connection, refresh])

  const accounts = useMemo(
    () => mergeAccountsWithLiveDevices(rawAccounts, devices),
    [rawAccounts, devices],
  )

  return {
    rev,
    accounts,
    adoptable,
    loading,
    refresh,
  }
}
