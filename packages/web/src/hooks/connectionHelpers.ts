import type { DeviceSummary, Project, UpdateRecord } from '@starhive/protocol'

import { isApiError, type ApiClient } from '../api/client'
import type { GatewayInfoResponse } from '../api/types'
import { getPersistentCache, type CacheMetaRecord } from '../cache'
import { clearAllInMemoryChatCaches } from '../chatCore'
import { networkErrorText } from '../copy'
import { detectHostKind } from '../lib/clientBridge'

export interface BootstrapRetryState {
  attempt: number
  retrying: boolean
  nextRetryAt: number | null
  lastError: string
  /** 连续失败首次发生的时间戳（ms），供乐观放行模式判断超过 8s 后展示非阻塞恢复条。 */
  firstFailedAt?: number | null
  /** 是否已由 IndexedDB 缓存乐观放行进入工作台。 */
  optimisticAuthed?: boolean
}

export const INITIAL_BOOTSTRAP_RETRY: BootstrapRetryState = {
  attempt: 0,
  retrying: false,
  nextRetryAt: null,
  lastError: '',
  firstFailedAt: null,
  optimisticAuthed: false,
}

export const RECONNECT_AUTH_PROBE_MIN_INTERVAL_MS = 4_000
export const DESKTOP_BOOTSTRAP_RETRY_BASE_MS = 500
export const DESKTOP_BOOTSTRAP_RETRY_MAX_MS = 5_000
export const OPTIMISTIC_RECOVERY_BANNER_DELAY_MS = 8_000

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

/** 核销 URL hash 中的 #login_ticket 并立刻清除 hash。 */
export async function redeemLoginTicketFromHash(api: ApiClient): Promise<void> {
  if (typeof window === 'undefined' || !window.location.hash.startsWith('#login_ticket=')) return
  const ticket = decodeURIComponent(window.location.hash.slice('#login_ticket='.length))
  try {
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
  } catch {
    // ignore
  }
  if (ticket.length > 0) {
    await api.loginWithTicket(ticket).catch(() => undefined)
  }
}

export function buildNextBootstrapRetryState(params: {
  attempt: number
  retryBaseMs: number
  error: unknown
  firstFailedAt: number
  optimisticAuthed: boolean
}): { delay: number; state: BootstrapRetryState } {
  const { attempt, retryBaseMs, error, firstFailedAt, optimisticAuthed } = params
  const delay = Math.min(DESKTOP_BOOTSTRAP_RETRY_MAX_MS, retryBaseMs * 2 ** Math.min(attempt, 4))
  const lastError = isApiError(error) && error.message.trim().length > 0 ? error.message : networkErrorText()
  return {
    delay,
    state: {
      attempt: attempt + 1,
      retrying: false,
      nextRetryAt: Date.now() + delay,
      lastError,
      firstFailedAt,
      optimisticAuthed,
    },
  }
}

/** 判断托管壳冷启动是否命中有效工作区与非空设备/Bot 快照，满足 SWR 乐观放行条件。 */
export function canOptimisticallyEnterWorkspace(meta: CacheMetaRecord | null): boolean {
  if (!isManagedShell() || meta === null) return false
  if (typeof meta.workspaceId !== 'string' || meta.workspaceId.trim().length === 0) return false
  return (meta.devicesSnapshot?.length ?? 0) > 0 || (meta.botsSnapshot?.length ?? 0) > 0
}

/** 冷启动从 IDB meta 异步回显设备与项目列表快照（未收到服务端实时数据前），并在托管壳命中缓存时触发乐观放行。 */
export function hydrateBootstrapMetaFromCache(opts: {
  isDisposed: () => boolean
  hasDevices: () => boolean
  hasProjects: () => boolean
  onDevices: (devices: DeviceSummary[]) => void
  onProjects: (projects: Project[]) => void
  onOptimisticReady?: () => void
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
    if (canOptimisticallyEnterWorkspace(meta)) {
      opts.onOptimisticReady?.()
    }
  })
}
