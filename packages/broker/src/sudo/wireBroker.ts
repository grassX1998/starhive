import type { BrokerReqBody, BrokerReqOp, BrokerResBody } from '@starhive/protocol'

import type { Logger } from '../log.js'
import { SudoBridgeServer, type SudoBridgeDispatcher } from './bridge.js'
import { createSudoClusterDispatcher, type SudoClusterMemberView } from './clusterDispatcher.js'
import { SudoService } from './service.js'

export interface BrokerSudoBundle {
  sudoService: SudoService
  sudoDispatcher: SudoBridgeDispatcher
  sudoBridge: SudoBridgeServer
}

export interface SudoPeerPoolLike {
  isOnline(deviceId: string): boolean
  request<T extends BrokerReqOp>(
    deviceId: string,
    op: T,
    body: BrokerReqBody<T>,
    timeoutMs?: number,
  ): Promise<BrokerResBody<T>>
}

export interface CreateBrokerSudoBundleParams {
  root: string
  selfDeviceId: string
  selfHostname: string
  getWorkspaceView: () => {
    selfRole: string
    isTrusted: boolean
    members: SudoClusterMemberView[]
  }
  getPeerPool: () => SudoPeerPoolLike | null
  logger: Logger
}

/** 统一装配 Broker 的本地 Sudo 服务、跨节点 Sudo 调度器与 Agent 会话桥接服务。 */
export function createBrokerSudoBundle(params: CreateBrokerSudoBundleParams): BrokerSudoBundle {
  const sudoService = new SudoService({ root: params.root, logger: params.logger })
  const sudoDispatcher = createSudoClusterDispatcher({
    selfDeviceId: params.selfDeviceId,
    selfHostname: params.selfHostname,
    sudoService,
    getSelfRole: () => params.getWorkspaceView().selfRole,
    isSelfTrusted: () => params.getWorkspaceView().isTrusted,
    listMembers: () => params.getWorkspaceView().members,
    isPeerOnline: deviceId => params.getPeerPool()?.isOnline(deviceId) ?? false,
    requestPeer: (deviceId, op, body, timeoutMs) => {
      const pool = params.getPeerPool()
      if (pool === null) {
        return Promise.reject(new Error('当前节点未初始化跨节点 Peer 连接池，无法远程调度'))
      }
      return pool.request(deviceId, op, body as BrokerReqBody<typeof op>, timeoutMs)
    },
  })
  const sudoBridge = new SudoBridgeServer({
    root: params.root,
    dispatcher: sudoDispatcher,
    logger: params.logger,
  })
  return { sudoService, sudoDispatcher, sudoBridge }
}
