import {
  isWindowsPath,
  normalizeCrossPlatformPath,
  projectDisplayName,
  type BrokerFeature,
  type BrokerReqBody,
  type BrokerReqOp,
  type BrokerResBody,
  type DeviceSummary,
  type EngineName,
  type HostAgentStateBoard,
} from '@starhive/protocol'

import type { Logger } from '../log.js'
import type { PeerPoolEventListener } from '../mesh/peerPoolEvents.js'
import type { PeerEffectiveRole } from './types.js'

/** `MtlsPeerPool` 供 Host Agent 跨设备模块消费的最小抽象接口。 */
export interface HostRemotePeerPool {
  listSummaries(): DeviceSummary[]
  getSummary(deviceId: string): DeviceSummary | undefined
  isOnline(deviceId: string): boolean
  hasFeature(deviceId: string, feature: BrokerFeature): boolean
  ensureConnected(deviceId: string, timeoutMs?: number): Promise<boolean>
  request<T extends BrokerReqOp>(
    deviceId: string,
    op: T,
    body: BrokerReqBody<T>,
    timeoutMs?: number,
  ): Promise<BrokerResBody<T>>
  addEventListener?(listener: PeerPoolEventListener): () => void
  acquireKeepAlive?(reason: string): void
  releaseKeepAlive?(reason: string): void
}

export interface ClusterProjectItem {
  deviceId: string
  hostname: string
  online: boolean
  projectPath: string
  projectName: string
  activeTasks: number
  blockedDecisions: number
}

export interface HostRemoteClusterDeps {
  selfDeviceId: string
  getSelfHostname: () => string
  getSelfSummary?: () => DeviceSummary | undefined
  getSelfRole?: () => PeerEffectiveRole
  getPeerRole?: (deviceId: string) => PeerEffectiveRole
  getCallerBotId?: () => string | undefined
  listLocalManagedProjects: () => string[]
  getLocalDeviceBoard: () => Promise<HostAgentStateBoard>
  getPeerPool: () => HostRemotePeerPool | null
  overviewRpcTimeoutMs?: number
  overviewFailureCooldownMs?: number
  onOverviewUpdated?: (deviceId: string) => void
  now?: () => Date
  logger?: Logger
}

export interface CachedPeerOverview {
  fetchedAt: number
  managedProjectsCount: number
  activeTasksCount: number
  blockedDecisionsCount: number
  projects: ClusterProjectItem[]
}

export function isTrustedRole(role: PeerEffectiveRole): boolean {
  return role === 'root' || role === 'trusted'
}

export function projectNameOf(projectPath: string): string {
  return projectDisplayName(projectPath)
}

export function remoteProjectKey(projectPath: string): string {
  const norm = normalizeCrossPlatformPath(projectPath)
  return isWindowsPath(norm) ? norm.toLowerCase() : norm
}

export function extractEngines(summary: DeviceSummary | undefined): EngineName[] | undefined {
  if (summary?.engines === undefined) return undefined
  const names = Object.entries(summary.engines)
    .filter(([, st]) => st?.status === 'ready')
    .map(([name]) => name as EngineName)
  return names.length > 0 ? names : undefined
}

export function createAbortError(): Error {
  const err = new Error('远端委派已中止')
  err.name = 'AbortError'
  return err
}

export function withRpcTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
      timer.unref?.()
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}
