import type { BrokerRequestFrame } from '@starhive/protocol'

import { BrokerRequestError } from '../shared/errors.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'

/**
 * 无论目标节点角色为何，均强制要求调用方为 Root / Trusted 管理角色的 RPC 集合。
 */
const ADMIN_ONLY_OPS = new Set<string>([
  'node.webConfig.set',
  'broker.directUpdate',
  'broker.update',
  'config.update',
  'agentConfig.apply',
  'agentConfig.syncSkillSource',
  'agentConfig.fetchSkillSource',
  'agentConfig.fetchSkillBlob',
  'tailnet.policy.publish',
  'tailnet.policy.rollback',
  'scm.accountPut',
  'scm.accountDelete',
  'engines.ensure',
  'engines.updateSystem',
  'sudo.exec',
  'sudo.audit',
])

/**
 * 在特权节点（root / trusted）上，允许远端 untrusted 对端访问的最小只读发现/状态 RPC 白名单。
 * 其余执行、终端、文件系统、Git、对话、任务、HostAgent 与项目写操作一律拒绝，杜绝跨权限级提权。
 */
const UNTRUSTED_READONLY_ON_PRIVILEGED_OPS = new Set<string>([
  'projects.list',
  'usage.query',
  'node.webConfig.get',
  'tailnet.policy.get',
  'tailnet.policy.validate',
  'tailnet.policy.simulate',
  'session.list',
  'sudo.status',
])

/**
 * PeerServer / PeerSession 服务端纵深授权检查（P0-1 & P1-5）：
 * 1. 管理面 RPC 强制要求调用方为活跃 Root / Trusted；
 * 2. 特权节点（Root / Trusted）对远端 untrusted 对端实施严格权限隔离，拦截执行/文件/终端/对话等提权面；
 * 3. `subtask.*` RPC 强制校验请求体声明的 `parentNodeId` 严格等于已认证的 mTLS `peerDeviceId`。
 */
export function assertPeerRequestAuthorized(input: {
  frame: BrokerRequestFrame
  peerDeviceId: string
  selfDeviceId: string
  workspace: WorkspaceRuntime | null
}): void {
  const { frame, peerDeviceId, selfDeviceId, workspace } = input

  if (workspace !== null) {
    const callerTrusted = workspace.isTrustedRole(peerDeviceId)
    if (ADMIN_ONLY_OPS.has(frame.op) && !callerTrusted) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `设备 ${peerDeviceId} 非管理角色，无权调用 ${frame.op}`,
      )
    }
    const isRemote = peerDeviceId !== selfDeviceId
    if (
      isRemote &&
      workspace.isTrusted &&
      !callerTrusted &&
      !UNTRUSTED_READONLY_ON_PRIVILEGED_OPS.has(frame.op)
    ) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `非管理角色设备 ${peerDeviceId} 无权在特权管理节点上调用 ${frame.op}`,
      )
    }
  }

  // P1-5: 校验 Mesh 层 subtask.* 请求中的 parentNodeId 必须等于 mTLS 已认证的对端 deviceId。
  if (frame.op === 'subtask.create') {
    const claimed = (frame.body as { parent?: { nodeId?: string } }).parent?.nodeId
    if (claimed !== peerDeviceId) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        'subtask.create 的 parent.nodeId 与已认证对端设备身份不匹配',
      )
    }
  } else if (
    frame.op === 'subtask.dispatch' ||
    frame.op === 'subtask.detail' ||
    frame.op === 'subtask.interrupt' ||
    frame.op === 'subtask.archive'
  ) {
    const claimed = (frame.body as { parentNodeId?: string }).parentNodeId
    if (claimed !== peerDeviceId) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `${frame.op} 的 parentNodeId 与已认证对端设备身份不匹配`,
      )
    }
  }
}
