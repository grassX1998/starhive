import type { DeviceSummary, Project, UpdateRecord } from '@starhive/protocol'

import { isApiError } from '../api/client'
import type { GatewayInfoResponse } from '../api/types'
import { getPersistentCache } from '../cache'
import { clearAllInMemoryChatCaches } from '../chatCore'
import { detectHostKind } from '../lib/clientBridge'

export interface BootstrapRetryState {
  attempt: number
  retrying: boolean
  nextRetryAt: number | null
  lastError: string
}

export const INITIAL_BOOTSTRAP_RETRY: BootstrapRetryState = {
  attempt: 0,
  retrying: false,
  nextRetryAt: null,
  lastError: '',
}

export const RECONNECT_AUTH_PROBE_MIN_INTERVAL_MS = 4_000
export const DESKTOP_BOOTSTRAP_RETRY_BASE_MS = 500
export const DESKTOP_BOOTSTRAP_RETRY_MAX_MS = 5_000

export function isManagedShell(): boolean {
  const kind = detectHostKind()
  if (kind === 'desktop' || kind === 'android') return true
  return (
    typeof window !== 'undefined' &&
    (window as { starhiveDesktop?: unknown }).starhiveDesktop !== undefined
  )
}

export function isTransientDesktopBootstrapError(error: unknown): boolean {
  if (isApiError(error)) {
    return error.status === 502 || error.status === 503 || error.status === 504 || error.status === 0
  }
  return true
}

export function isTerminalUpdateStatus(status: UpdateRecord['status']): boolean {
  return (
    status === 'succeeded' ||
    status === 'rolled_back' ||
    status === 'failed' ||
    status === 'halted' ||
    status === 'unknown'
  )
}

export function updateNotifyKey(
  update: Pick<UpdateRecord, 'updateId' | 'target' | 'from' | 'to' | 'status'>,
): string {
  if (update.status !== 'succeeded') {
    return `${update.target}\u0000${update.from}\u0000${update.to}\u0000${update.status}`
  }
  return `${update.updateId}\u0000${update.status}`
}

export function hasActiveGatewayUpdate(updates: readonly UpdateRecord[]): boolean {
  return updates.some(
    update =>
      update.target === 'gateway' &&
      (update.status === 'pending' || update.status === 'running'),
  )
}

/** 同步 gatewayInfo 中的 workspaceId 至 IDB；若切换了工作区则同步清空内存缓存。 */
export function syncCacheWorkspaceFromGateway(info: GatewayInfoResponse | undefined): void {
  const workspaceId = info?.workspace?.workspaceId
  if (workspaceId === undefined || workspaceId.trim() === '') return
  void getPersistentCache()
    .setActiveWorkspaceId(workspaceId)
    .then(({ cleared }) => {
      if (cleared) clearAllInMemoryChatCaches()
    })
}

/** 登出或设备被吊销时原子清空内存与 IndexedDB 全库。 */
export function clearAllClientCaches(): void {
  clearAllInMemoryChatCaches()
  void getPersistentCache().clearAll()
}

export function persistDevicesSnapshot(devices: readonly DeviceSummary[]): void {
  getPersistentCache().schedulePatchMeta({ devicesSnapshot: [...devices] })
}

export function persistProjectsSnapshot(projects: readonly Project[]): void {
  getPersistentCache().schedulePatchMeta({ projectsSnapshot: [...projects] })
}

/** 冷启动从 IDB meta 异步回显设备与项目列表快照（未收到服务端实时数据前）。 */
export function hydrateBootstrapMetaFromCache(opts: {
  isDisposed: () => boolean
  hasDevices: () => boolean
  hasProjects: () => boolean
  onDevices: (devices: DeviceSummary[]) => void
  onProjects: (projects: Project[]) => void
}): void {
  if (!getPersistentCache().isAvailable()) return
  void getPersistentCache().readMeta().then(meta => {
    if (opts.isDisposed() || meta === null) return
    if (!opts.hasDevices() && (meta.devicesSnapshot?.length ?? 0) > 0) {
      opts.onDevices(meta.devicesSnapshot!)
    }
    if (!opts.hasProjects() && (meta.projectsSnapshot?.length ?? 0) > 0) {
      opts.onProjects(meta.projectsSnapshot!)
    }
  })
}
