import type { SudoExecRequest } from '@starhive/protocol'

import { BrokerRequestError } from '../shared/errors.js'
import type { SudoBridgeDispatcher, SudoClusterNodeInfo } from './bridge.js'
import type { SudoService } from './service.js'

export interface SudoClusterMemberView {
  deviceId: string
  hostname: string
  role: string
}

export interface SudoClusterDispatcherDeps {
  selfDeviceId: string
  selfHostname: string
  sudoService: SudoService
  getSelfRole: () => string
  isSelfTrusted: () => boolean
  listMembers: () => SudoClusterMemberView[]
  isPeerOnline: (deviceId: string) => boolean
  requestPeer: (
    deviceId: string,
    op: 'sudo.status' | 'sudo.exec' | 'sudo.audit',
    body: unknown,
    timeoutMs?: number,
  ) => Promise<unknown>
}

/**
 * 统一本机与跨节点 Sudo 调度器（供 `SudoBridgeServer` 与 `LocalControlServer` 共用）：
 * - 本机直接调用 `SudoService`；
 * - 远端目标按 `deviceId` 或 `hostname` 解析，发起前强制校验本机为 `root`/`trusted` 且非 Subtask，
 *   再通过 mTLS PeerPool 1 跳直连目标节点执行（目标节点仍会经 mTLS + `peerAuthz` 二次验权）。
 */
export function createSudoClusterDispatcher(
  deps: SudoClusterDispatcherDeps,
): SudoBridgeDispatcher {
  const resolveTarget = (targetNode?: string): { deviceId: string; isSelf: boolean } => {
    const trimmed = targetNode?.trim()
    if (trimmed === undefined || trimmed.length === 0 || trimmed === 'local' || trimmed === 'self') {
      return { deviceId: deps.selfDeviceId, isSelf: true }
    }
    if (trimmed === deps.selfDeviceId || trimmed === deps.selfHostname) {
      return { deviceId: deps.selfDeviceId, isSelf: true }
    }
    const members = deps.listMembers()
    const byId = members.find(m => m.deviceId === trimmed)
    if (byId !== undefined) {
      return { deviceId: byId.deviceId, isSelf: byId.deviceId === deps.selfDeviceId }
    }
    const byHost = members.filter(m => m.hostname === trimmed)
    if (byHost.length === 1) {
      return { deviceId: byHost[0]!.deviceId, isSelf: byHost[0]!.deviceId === deps.selfDeviceId }
    }
    if (byHost.length > 1) {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        `主机名 "${trimmed}" 匹配到多个节点，请改用精确 deviceId`,
      )
    }
    throw new BrokerRequestError('NOT_FOUND', `未找到目标节点 "${trimmed}"`)
  }

  const assertCanCallRemote = (actionLabel: string, isSubtask: boolean): void => {
    if (isSubtask) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `跨项目 Subtask 会话禁止远程${actionLabel}`,
      )
    }
    if (!deps.isSelfTrusted()) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `当前节点角色为 ${deps.getSelfRole()}，仅 root/trusted 节点允许远程${actionLabel}`,
      )
    }
  }

  return {
    async listNodes(): Promise<SudoClusterNodeInfo[]> {
      const members = deps.listMembers()
      if (members.length === 0) {
        return [
          {
            deviceId: deps.selfDeviceId,
            hostname: deps.selfHostname,
            role: deps.getSelfRole(),
            online: true,
            isSelf: true,
          },
        ]
      }
      return members.map(m => ({
        deviceId: m.deviceId,
        hostname: m.hostname,
        role: m.role,
        online: m.deviceId === deps.selfDeviceId ? true : deps.isPeerOnline(m.deviceId),
        isSelf: m.deviceId === deps.selfDeviceId,
      }))
    },

    async getStatus(targetNode?: string, opts?: { isSubtask?: boolean }): Promise<unknown> {
      const target = resolveTarget(targetNode)
      if (target.isSelf) {
        return deps.sudoService.getStatus()
      }
      assertCanCallRemote('查询远端 sudo 状态', opts?.isSubtask === true)
      return deps.requestPeer(target.deviceId, 'sudo.status', {}, 15_000)
    },

    async exec(
      req: SudoExecRequest,
      opts: { targetNode?: string; isSubtask: boolean },
    ): Promise<unknown> {
      if (opts.isSubtask) {
        throw new BrokerRequestError('UNAUTHORIZED', '跨项目 Subtask 会话禁止执行 sudo 命令')
      }
      const target = resolveTarget(opts.targetNode)
      if (target.isSelf) {
        return deps.sudoService.exec(req, {
          deviceId: deps.selfDeviceId,
          role: deps.getSelfRole(),
          isRemote: false,
        })
      }
      assertCanCallRemote('执行 sudo 命令', opts.isSubtask)
      const timeoutMs = (req.timeoutMs ?? 60_000) + 15_000
      return deps.requestPeer(target.deviceId, 'sudo.exec', req, timeoutMs)
    },

    async audit(opts: {
      targetNode?: string
      limit?: number
      isSubtask: boolean
    }): Promise<unknown> {
      if (opts.isSubtask) {
        throw new BrokerRequestError('UNAUTHORIZED', '跨项目 Subtask 会话禁止查询 sudo 审计日志')
      }
      const target = resolveTarget(opts.targetNode)
      const limit = opts.limit ?? 20
      if (target.isSelf) {
        return deps.sudoService.listAudit(limit)
      }
      assertCanCallRemote('查询远端 sudo 审计日志', opts.isSubtask)
      return deps.requestPeer(target.deviceId, 'sudo.audit', { limit }, 15_000)
    },
  }
}
