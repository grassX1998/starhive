import type { AccountRuntimeSnapshot, SubscriptionAccountConfig } from '@starhive/protocol'

import type { AgentConfigManager } from '../agentConfig/index.js'
import type { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'
import type { EngineManager } from '../engines/installer.js'
import type { SystemEngineProbe } from '../engines/system.js'
import type { HostRemotePeerPool } from '../hostAgent/remoteClusterTypes.js'
import type { Logger } from '../log.js'
import { AccountService, type AccountServicePeerTransport } from './service.js'

export interface CreateBrokerAccountServiceInput {
  root: string
  home: string
  selfDeviceId: string
  toolsEnv: NodeJS.ProcessEnv
  getAgentConfig: () => AgentConfigManager | null
  getWorkspaceAgentConfig?: () => WorkspaceAgentConfigService | null
  getEngines: () => EngineManager | null
  getSystemEngines: () => SystemEngineProbe | null
  getPeerPool?: () => HostRemotePeerPool | null
  getActiveAccountSessionCounts?: () => Record<string, number>
  onLocalAccountSnapshotsChanged?: (snapshots: AccountRuntimeSnapshot[]) => void
  logger: Logger
}

/**
 * 在 Broker 宿主内装配 `AccountService`：
 * - 优先从 `WorkspaceAgentConfigService`（NS2 最新真相源）读取 `accounts[]`，缺省回退已渲染 `AgentConfigManager`；
 * - 复用 `MtlsPeerPool` 发起 `:8445` mTLS `account.lend` / `account.status` / `account.revoke`。
 */
export function createBrokerAccountService(input: CreateBrokerAccountServiceInput): AccountService {
  const getAccounts = (): readonly SubscriptionAccountConfig[] => {
    const wsCfg = input.getWorkspaceAgentConfig?.()
    if (wsCfg !== null && wsCfg !== undefined) {
      try {
        return wsCfg.getConfig().accounts ?? []
      } catch {
        // 兼容未初始化或 schema 过渡期，回退已应用配置
      }
    }
    return input.getAgentConfig()?.currentConfig()?.accounts ?? []
  }

  const getPeerTransport = (): AccountServicePeerTransport | null => {
    const pool = input.getPeerPool?.()
    if (pool === null || pool === undefined) return null
    return {
      isOnline: deviceId => pool.isOnline(deviceId),
      ensureConnected: (deviceId, timeoutMs) => pool.ensureConnected(deviceId, timeoutMs),
      requestLend: (hostDeviceId, body, timeoutMs) =>
        pool.request(hostDeviceId, 'account.lend', body, timeoutMs),
      requestStatus: (hostDeviceId, body, timeoutMs) =>
        pool.request(hostDeviceId, 'account.status', body, timeoutMs),
      sendRevoke: (peerDeviceId, body, timeoutMs) =>
        pool.request(peerDeviceId, 'account.revoke', body, timeoutMs),
    }
  }

  return new AccountService({
    root: input.root,
    home: input.home,
    selfDeviceId: input.selfDeviceId,
    getAccounts,
    resolveBinPath: engine => input.getEngines()?.installed(engine)?.binPath ?? null,
    getProxyEnv: async () => (await input.getSystemEngines()?.proxyEnv().catch(() => ({}))) ?? {},
    getPeerTransport,
    ...(input.getActiveAccountSessionCounts !== undefined
      ? { getActiveAccountSessionCounts: input.getActiveAccountSessionCounts }
      : {}),
    ...(input.onLocalAccountSnapshotsChanged !== undefined
      ? { onLocalAccountSnapshotsChanged: input.onLocalAccountSnapshotsChanged }
      : {}),
    baseEnv: input.toolsEnv,
    logger: input.logger,
  })
}
