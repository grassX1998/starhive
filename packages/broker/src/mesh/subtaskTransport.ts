import type {
  BrokerReqBody,
  BrokerReqOp,
  BrokerResBody,
  ClusterProject,
  DeviceSummary,
  PeerProjectItem,
  SubtaskNodeOp,
} from '@starhive/protocol'

import type { ClusterTransport } from '../chat/subtaskIpc.js'
import type { Logger } from '../log.js'
import type { PeerPoolCallbacks } from './peerPool.js'

/** `MtlsPeerPool` 的最小子集接口（便于单测 mock 与解耦）。 */
export interface MeshSubtaskPeerPool {
  listSummaries(): DeviceSummary[]
  getSummary(deviceId: string): DeviceSummary | undefined
  isOnline(deviceId: string): boolean
  ensureConnected(deviceId: string, timeoutMs?: number): Promise<boolean>
  request<T extends BrokerReqOp>(
    deviceId: string,
    op: T,
    body: BrokerReqBody<T>,
    timeoutMs?: number,
  ): Promise<BrokerResBody<T>>
}

export interface MeshClusterTransportOptions {
  selfNodeId: string
  getSelfHostname: () => string
  listLocalProjects: () => PeerProjectItem[]
  getPeerPool: () => MeshSubtaskPeerPool | null
  connectTimeoutMs?: number
  projectQueryTimeoutMs?: number
  logger?: Logger
}

function projectNameFromPath(path: string): string {
  if (path === '/') return '/'
  const trimmed = path.endsWith('/') ? path.slice(0, -1) : path
  return trimmed.split('/').pop() ?? trimmed
}

/** 构造仅用于 Subtask 出站 RPC 的空回调（不订阅终端/聊天推送流）。 */
export function createNoopPeerPoolCallbacks(): PeerPoolCallbacks {
  return {
    onDeviceChanged: () => undefined,
    onPeerDisconnected: () => undefined,
    onExecOutput: () => undefined,
    onExecExit: () => undefined,
    onFsChanged: () => undefined,
    onChatEvent: () => undefined,
    onTaskSetupProgress: () => undefined,
    onTaskRemoteStatus: () => undefined,
    onEnginesStatus: () => undefined,
    onProjectsChanged: () => undefined,
    onTerminalData: () => undefined,
    onTermClosed: () => undefined,
  }
}

/**
 * 分布式 mesh.v1 优先的跨项目 Subtask 传输层：
 * 1. 项目发现：本机 `LocalProjectsStore`（0 跳）+ 签名 Peer 目录内各节点直连 `projects.list`（1 跳 mTLS）；
 *    仅在已连兼容网关时补充合并非 mesh 遗留节点，零中心关系库依赖。
 * 2. 跨节点 RPC：优先经 `MtlsPeerPool` 1 跳直连目标节点 `:8445` 调用 `subtask.*`；
 *    仅当目标节点不在 mesh 目录或 mesh 不可达时，降级到无状态网关中继 `cluster.nodeCall`。
 */
export function createMeshClusterTransport(options: MeshClusterTransportOptions): ClusterTransport {
  const connectTimeoutMs = options.connectTimeoutMs ?? 3_000
  const projectQueryTimeoutMs = options.projectQueryTimeoutMs ?? 3_000

  return {
    selfNodeId: options.selfNodeId,

    async listClusterProjects(): Promise<ClusterProject[]> {
      const byKey = new Map<string, ClusterProject>()
      const put = (project: ClusterProject): void => {
        const key = `${project.nodeId}\u0000${project.path}`
        const existing = byKey.get(key)
        if (existing === undefined || (!existing.online && project.online)) {
          byKey.set(key, project)
        }
      }

      // 1. 本机项目（0 跳，完全不依赖中心网关）
      const selfHostname = options.getSelfHostname()
      for (const item of options.listLocalProjects()) {
        put({
          nodeId: options.selfNodeId,
          hostname: selfHostname,
          online: true,
          path: item.path,
          name: projectNameFromPath(item.path),
        })
      }

      // 2. mesh.v1 P2P 直连收集域内其他节点项目
      const pool = options.getPeerPool()
      if (pool !== null) {
        const summaries = pool.listSummaries()
        await Promise.all(
          summaries.map(async summary => {
            try {
              const online =
                pool.isOnline(summary.deviceId) ||
                (await pool.ensureConnected(summary.deviceId, connectTimeoutMs))
              if (!online) return
              const res = await pool.request(
                summary.deviceId,
                'projects.list',
                {},
                projectQueryTimeoutMs,
              )
              for (const item of res.projects) {
                put({
                  nodeId: summary.deviceId,
                  hostname: summary.hostname,
                  online: true,
                  path: item.path,
                  name: projectNameFromPath(item.path),
                })
              }
            } catch (error) {
              options.logger?.debug(
                `mesh subtask project discovery skipped for ${summary.deviceId}: ${String(error)}`,
              )
            }
          }),
        )
      }

      return [...byKey.values()]
    },

    async callNode(targetNodeId: string, op: SubtaskNodeOp, body: unknown): Promise<unknown> {
      const pool = options.getPeerPool()
      if (pool !== null && pool.getSummary(targetNodeId) !== undefined) {
        const connected =
          pool.isOnline(targetNodeId) ||
          (await pool.ensureConnected(targetNodeId, connectTimeoutMs))
        if (connected) {
          return pool.request(
            targetNodeId,
            op,
            body as BrokerReqBody<typeof op>,
            ...(op === 'subtask.archive' ? [65_000] : []),
          )
        }
      }

      throw new Error(`目标节点 ${targetNodeId} 当前不可达（P2P mTLS 直连未就绪）`)
    },
  }
}
