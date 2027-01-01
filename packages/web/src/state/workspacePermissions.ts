import type { WorkspaceStatusResponse } from '@starhive/protocol'

import type { GatewayWorkspaceInfo } from '../api/types'

export const ROOT_ONLY_APPROVE_HINT = '仅集群根（Root）节点可批准新设备入域'
export const ROOT_ONLY_REVOKE_HINT = '仅集群根（Root）节点可吊销工作区成员'
export const ROOT_ONLY_REMOVE_DEVICE_HINT = '仅集群根（Root）节点可移除设备'
export const ROOT_ONLY_SSH_ONBOARD_HINT =
  'SSH 一键纳管需由集群根（Root）节点签发 Member Bundle，请前往 Root 节点操作或改用配对码 / 离线接入'

export interface WorkspacePermissions {
  hasWorkspace: boolean
  canWriteWorkspace: boolean
  isRoot: boolean
  canApproveJoin: boolean
  canRejectJoin: boolean
  canRevokeMember: boolean
  canRemoveDevice: boolean
  canSshOnboard: boolean
}

/**
 * Zero-Hub 工作区前端单一真相源权限派生（严格 fail-closed）：
 * - 与服务端 `workspace.ts` / `onboarding.ts` 严格对齐：
 *   approve join / revoke member / remove device / SSH onboarding 均仅 Root 可执行；
 *   invite / reject join / rename device 活跃成员（canWrite）可执行；
 * - 当初始化尚未就绪或 `/api/gateway` 降级缺 `workspace` 字段（既无 workspaceStatus 也无 gatewayWorkspace）时，
 *   一律按 fail-closed 返回 `canWriteWorkspace: false`、`isRoot: false`。
 */
export function resolveWorkspacePermissions(params: {
  connectionCanWrite: boolean
  gatewayWorkspace?: GatewayWorkspaceInfo | undefined
  workspaceStatus?: Pick<WorkspaceStatusResponse, 'canWrite' | 'isRoot'> | null | undefined
}): WorkspacePermissions {
  const { connectionCanWrite, gatewayWorkspace, workspaceStatus } = params
  const hasWorkspace = workspaceStatus != null || gatewayWorkspace !== undefined
  const canWriteWorkspace =
    connectionCanWrite &&
    (workspaceStatus != null
      ? workspaceStatus.canWrite === true
      : gatewayWorkspace !== undefined
        ? gatewayWorkspace.canWrite === true
        : false)
  const isRoot =
    canWriteWorkspace &&
    (workspaceStatus != null
      ? workspaceStatus.isRoot === true
      : gatewayWorkspace?.role === 'root')

  return {
    hasWorkspace,
    canWriteWorkspace,
    isRoot,
    canApproveJoin: isRoot,
    canRejectJoin: canWriteWorkspace,
    canRevokeMember: isRoot,
    canRemoveDevice: isRoot,
    canSshOnboard: isRoot,
  }
}
